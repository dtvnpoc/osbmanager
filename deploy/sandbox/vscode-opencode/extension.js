// @ts-check
// OSB OpenCode for VS Code: a chat with the sandbox's own OpenCode server, plus settings sync.
'use strict'

const vscode = require('vscode')
const fs = require('node:fs/promises')
const path = require('node:path')
const crypto = require('node:crypto')
const { pathToFileURL } = require('node:url')
const { OpenCode } = require('./api')
const { SettingsSync } = require('./sync')
const {
  projectMessages,
  applyDraftEvents,
  mergeDrafts,
  rebaseDrafts,
  buildPrompt,
  sessionSelection,
  projectForm,
  checkFormAnswer,
  eventSession,
  redactConfig,
  configHealth,
  parseSlashCommand,
  agentMentions,
  projectSubagents,
  projectGoal,
  latestTodos,
  projectInbox,
} = require('./lib')
const { PluginsView } = require('./plugins')

/** @typedef {{ opencode: { url: string, password: string }, workspace: string, manager?: { url: string, token: string } }} Config */

/** `/run/osb/vscode.json` from the sandbox entrypoint, else the osbOpencode.* settings. */
async function loadConfig() {
  const file = process.env.OSB_VSCODE_CONFIG
  if (file) {
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8'))
      if (parsed?.opencode?.url && typeof parsed.opencode.password === 'string') return /** @type {Config} */ (parsed)
    } catch {
      // fall back to settings
    }
  }
  const settings = vscode.workspace.getConfiguration('osbOpencode')
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
  return {
    opencode: { url: settings.get('url', 'http://127.0.0.1:4096'), password: settings.get('password', '') },
    workspace: settings.get('directory', '') || folder || process.cwd(),
  }
}

const REFRESH_EVENTS = new Set([
  'session.step.ended',
  'session.step.failed',
  'session.execution.started',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.agent.selected',
  'session.model.selected',
  'session.compaction.ended',
  'session.shell.ended',
  'session.inbox.delivered',
  'session.compaction.started',
  'session.revert.staged',
  'session.revert.cleared',
  'session.revert.committed',
])
/** Largest image the chat attaches (OpenCode accepts up to 20 MB per file). */
const MAX_ATTACHMENT = 10 * 1024 * 1024
const CATALOG_EVENTS = new Set([
  'agent.updated',
  'model.updated',
  'provider.updated',
  'models-dev.refreshed',
  'plugin.updated',
  'command.updated',
  'skill.updated',
  'mcp.status.changed',
  'config.updated',
])
const GOAL_EVENT = 'rpc.opencode.goal.changed'
const REQUEST_EVENTS = new Set([
  'permission.asked',
  'permission.replied',
  'form.created',
  'form.replied',
  'form.cancelled',
  'session.inbox.enqueued',
  'session.inbox.delivery.changed',
  'session.inbox.cancelled',
  'session.inbox.delivered',
])
const DELTA_EVENTS = new Set([
  'session.text.delta',
  'session.reasoning.delta',
  'session.tool.input.started',
  'session.tool.called',
  'session.tool.progress',
  'session.tool.success',
  'session.tool.failed',
])

const WORKSPACE_KEY = 'osbOpencode.workspace'

class Chat {
  /** @param {vscode.ExtensionContext} context @param {Config} config */
  constructor(context, config) {
    this.context = context
    // A folder picked with "Switch workspace" wins over the sandbox default, per browser.
    const picked = context.globalState.get(WORKSPACE_KEY)
    this.config = typeof picked === 'string' && path.isAbsolute(picked) ? { ...config, workspace: picked } : config
    this.defaultWorkspace = config.workspace
    this.api = new OpenCode({ url: config.opencode.url, password: config.opencode.password, directory: this.config.workspace })
    /** @type {vscode.EventEmitter<void>} fires after each state change, for the plugin view */
    this.changedState = new vscode.EventEmitter()
    /** @type {vscode.WebviewView | undefined} */
    this.view = undefined
    /** @type {string | undefined} */
    this.sessionID = context.workspaceState.get('osbOpencode.session')
    this.sessions = []
    this.messages = []
    /** @type {any[]} */
    this.drafts = []
    this.permissions = []
    this.forms = []
    this.busy = new Set()
    this.agents = []
    /** @type {{ id: string, name: string, mode: string, description: string }[]} every visible agent, for @mentions */
    this.allAgents = []
    /** @type {{ name: string, description: string }[]} slash commands */
    this.commands = []
    /** @type {ReturnType<typeof projectGoal>} the current session's goal */
    this.goal = null
    /** @type {ReturnType<typeof projectSubagents>} child sessions of the current session */
    this.subagents = []
    /** @type {{ id: string, title: string }[]} parents walked through to reach a subagent */
    this.trail = []
    /** Title of the subagent being shown (it is not in the top-level list). */
    this.title = ''
    this.models = { models: [], default: null }
    this.selection = { agent: undefined, model: undefined }
    this.connected = false
    this.error = ''
    this.changed = 0
    /** @type {{ id: string, path: string, file?: boolean, startLine?: number, endLine?: number, code?: string, language?: string }[]} */
    this.context_ = []
    /** @type {{ id: string, name: string, mime: string, uri: string, size: number }[]} pasted or dropped images */
    this.attachments = []
    /** The user message a staged revert starts at (undo), or undefined. @type {string | undefined} */
    this.revert = undefined
    /** @type {{ used: number, limit: number, measured: boolean } | null} */
    this.usage = null
    /** @type {{ content: string, status: string }[]} the agent's latest todo list */
    this.todos = []
    /** @type {{ id: string, text: string, delivery: 'steer' | 'queue' }[]} messages not delivered yet */
    this.inbox = []
    this.useCurrentFile = true
    this.notified = new Set()
    /** A new chat waiting for its first message: no session is created until then. */
    this.draft = false
    /** Answer permission requests with "once" automatically. */
    this.autoApprove = vscode.workspace.getConfiguration('osbOpencode').get('autoApprove', false) === true
    /** @type {Set<string>} requests already answered automatically */
    this.approved = new Set()
    this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100)
    this.status.command = 'osbOpencode.focusChat'
    this.status.name = 'OpenCode'
    this.status.text = '$(sparkle) OpenCode'
    this.status.tooltip = 'Open the OpenCode chat'
    this.status.show()
    this.abort = new AbortController()
    /** @type {NodeJS.Timeout | undefined} */
    this.refreshTimer = undefined
    /** @type {Record<string, boolean> | undefined} debounced parts waiting for the timer */
    this.pending = undefined
    /** @type {Record<string, boolean> | undefined} parts waiting for the running refresh */
    this.wanted = undefined
    /** @type {Promise<void> | undefined} */
    this.refreshing = undefined
    context.subscriptions.push(this.status, {
      dispose: () => {
        this.abort.abort()
        clearTimeout(this.commandTimer)
        clearTimeout(this.refreshTimer)
      },
    })
  }

  start() {
    void this.api.stream(
      (event) => this.onEvent(event),
      (state, error) => {
        const was = this.connected
        this.connected = state === 'connected'
        this.error = this.connected ? '' : error ? describe(error) : 'Reconnecting to OpenCodeâ€¦'
        if (this.connected && !was) void this.refresh({ all: true })
        else this.post()
      },
      this.abort.signal,
    )
    void this.refresh({ all: true })
  }

  /** @param {any} event */
  onEvent(event) {
    const data = event.data || {}
    const session = eventSession(event)
    if (event.type === GOAL_EVENT) {
      if (data.sessionID === this.sessionID) {
        this.goal = projectGoal(data.goal)
        this.post()
      }
      return
    }
    if (event.type === 'session.execution.started' && session) this.busy.add(session)
    if (/^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type) && session) this.busy.delete(session)
    // A subagent of the open chat started, finished or changed.
    if (session && session !== this.sessionID && this.subagents.some((s) => s.id === session) && /^session\.execution\./.test(event.type)) {
      this.schedule({ subagents: true }, 300)
    }
    if (event.type === 'session.created' || event.type === 'session.renamed' || event.type === 'session.deleted') {
      const parent = data.info?.parentID ?? data.parentID
      if (parent && parent === this.sessionID) this.schedule({ subagents: true }, 200)
      else this.schedule({ sessions: true })
    }
    // The first model/agent snapshot can come before plugins and providers settle.
    if (CATALOG_EVENTS.has(event.type)) this.schedule({ catalog: true }, 500)
    if (event.type === 'permission.asked' && session && this.autoApprove) {
      void this.approvePending(session)
      if (session !== this.sessionID) return
    }
    if (session && session !== this.sessionID) {
      if (event.type === 'permission.asked') void this.notifyPermission(session)
      if (REFRESH_EVENTS.has(event.type)) this.updateStatus()
      return
    }
    if (!session) return
    if (DELTA_EVENTS.has(event.type)) {
      const known = new Set(this.messages.map((m) => m.id))
      const { drafts, resync } = applyDraftEvents(this.drafts, [event], known)
      this.drafts = drafts
      if (resync) this.schedule({ messages: true }, 100)
      else this.post()
      if (event.type === 'session.tool.success' && /^(edit|write|patch|multiedit)$/i.test(this.toolName(data.id))) {
        this.schedule({ vcs: true }, 500)
      }
    } else if (REFRESH_EVENTS.has(event.type)) {
      this.schedule({ messages: true, vcs: /execution\.(succeeded|failed|interrupted)/.test(event.type) })
    } else if (REQUEST_EVENTS.has(event.type)) {
      this.schedule({ requests: true }, 100)
      if (event.type === 'permission.asked' && !this.autoApprove) void this.notifyPermission(session)
    }
    this.updateStatus()
  }

  /** @param {unknown} id */
  toolName(id) {
    for (const d of this.drafts) for (const t of d.tools) if (t.id === id) return t.name
    return ''
  }

  /**
   * Debounced refresh of parts of the state.
   * @param {{ all?: boolean, sessions?: boolean, messages?: boolean, requests?: boolean, vcs?: boolean, catalog?: boolean, subagents?: boolean }} what
   * @param {number} [delay]
   */
  schedule(what, delay = 250) {
    this.pending = { ...(this.pending || {}), ...what }
    clearTimeout(this.refreshTimer)
    this.refreshTimer = setTimeout(() => {
      const next = this.pending || {}
      this.pending = undefined
      void this.refresh(next)
    }, delay)
  }

  /**
   * Refreshes run one at a time: requests made meanwhile are merged into the next run, so a
   * slow older fetch can never overwrite newer state.
   * @param {{ all?: boolean, sessions?: boolean, messages?: boolean, requests?: boolean, vcs?: boolean, catalog?: boolean, subagents?: boolean }} what
   */
  refresh(what) {
    this.wanted = { ...(this.wanted || {}), ...what }
    if (!this.refreshing) {
      this.refreshing = (async () => {
        while (this.wanted) {
          const next = this.wanted
          this.wanted = undefined
          await this.load(next)
        }
      })().finally(() => (this.refreshing = undefined))
    }
    return this.refreshing
  }

  /** @param {{ all?: boolean, sessions?: boolean, messages?: boolean, requests?: boolean, vcs?: boolean, catalog?: boolean, subagents?: boolean }} what */
  async load(what) {
    const all = !!what.all
    try {
      if (all || what.sessions) {
        this.sessions = await this.api.sessions()
        // A subagent being viewed is not top-level; its parent must still exist.
        const anchor = this.trail[0]?.id ?? this.sessionID
        if (anchor && !this.sessions.some((s) => s.id === anchor)) {
          this.sessionID = undefined
          this.trail = []
          this.title = ''
        }
        // A new chat stays empty until its first message.
        if (!this.sessionID && !this.draft && this.sessions[0]) this.sessionID = this.sessions[0].id
      }
      if (all || what.catalog) {
        const [agents, models, commands] = await Promise.all([
          this.api.allAgents(),
          this.api.models(),
          this.api.commands().catch(() => this.commands),
        ])
        this.allAgents = agents
        this.agents = agents.filter((a) => a.mode !== 'subagent').map(({ id, name }) => ({ id, name }))
        this.models = models
        this.commands = commands
        // Plugin commands (`/goal`, `/review`â€¦) appear once the instance has
        // loaded its plugins; an early list can be empty.
        this.commandRetries = commands.length ? 0 : (this.commandRetries ?? 0) + 1
        // Own timer: `schedule` is debounced and would delay other refreshes.
        clearTimeout(this.commandTimer)
        if (!commands.length && this.commandRetries <= 5) {
          this.commandTimer = setTimeout(() => this.schedule({ catalog: true }, 0), 3000)
        }
      }
      if (all) this.busy = await this.api.active()
      const id = this.sessionID
      if (id && (all || what.messages)) {
        const [raw, info, usage] = await Promise.all([
          this.api.messages(id),
          this.api.session(id).catch(() => undefined),
          this.api.contextUsage(id).catch(() => null),
        ])
        if (id !== this.sessionID) return
        this.messages = projectMessages(raw)
        this.todos = latestTodos(raw)
        this.selection = sessionSelection(raw)
        if (info) this.revert = typeof info.revert?.messageID === 'string' ? info.revert.messageID : undefined
        this.usage = usage
        this.drafts = rebaseDrafts(this.drafts, this.messages)
        if (!all) this.busy = await this.api.active()
      }
      if (id && (all || what.messages || what.subagents)) {
        const [children, goal] = await Promise.all([
          this.api.children(id).catch(() => []),
          all || what.messages ? this.api.goal(id) : Promise.resolve(undefined),
        ])
        if (id !== this.sessionID) return
        this.subagents = projectSubagents(children, this.busy)
        if (goal !== undefined) this.goal = projectGoal(goal)
      }
      if (id && (all || what.requests || what.messages)) {
        const [permissions, forms, inbox] = await Promise.all([
          this.api.permissions(id),
          this.api.forms(id),
          this.api.inbox(id).catch(() => []),
        ])
        if (id !== this.sessionID) return
        this.permissions = permissions
        this.forms = forms.map(projectForm)
        this.inbox = projectInbox(inbox)
        // Requests from before auto-approve was on, or missed while disconnected.
        if (this.autoApprove && permissions.some((p) => !this.approved.has(p.id))) void this.approvePending(id)
      }
      if (!id) {
        this.messages = []
        this.drafts = []
        this.permissions = []
        this.forms = []
        this.subagents = []
        this.goal = null
        this.revert = undefined
        this.usage = null
        this.todos = []
        this.inbox = []
      }
      if (all || what.vcs) {
        this.changed = await this.api.vcsStatus().then(
          (files) => files.length,
          () => 0,
        )
      }
      this.error = this.connected || !all ? this.error : ''
    } catch (error) {
      this.error = describe(error)
    }
    this.updateStatus()
    this.post()
  }

  updateStatus() {
    const running = !!this.sessionID && this.busy.has(this.sessionID)
    this.status.text = running ? '$(loading~spin) OpenCode' : '$(sparkle) OpenCode'
    this.status.tooltip = running ? 'OpenCode is working. Click to open the chat.' : 'Open the OpenCode chat'
    void vscode.commands.executeCommand('setContext', 'osbOpencode.busy', running)
  }

  /** Allows (once) every open permission request of a session. @param {string} session */
  async approvePending(session) {
    let requests = []
    try {
      requests = await this.api.permissions(session)
    } catch {
      return
    }
    for (const request of requests) {
      if (this.approved.has(request.id)) continue
      this.approved.add(request.id)
      await this.guard(() => this.api.replyPermission(session, request.id, 'once'))
    }
    if (requests.length && session === this.sessionID) this.schedule({ requests: true }, 50)
  }

  /** Turns auto-approve on or off (kept in the user's settings) and clears what is waiting. @param {boolean} on */
  async setAutoApprove(on) {
    this.autoApprove = on
    await Promise.resolve(
      vscode.workspace.getConfiguration('osbOpencode').update?.('autoApprove', on, vscode.ConfigurationTarget?.Global ?? true),
    ).catch(() => undefined)
    // On the server too, so the open chat keeps going with VS Code closed.
    if (this.sessionID) await this.api.setAutoApprove(this.sessionID, on).catch(() => undefined)
    if (on) {
      const sessions = new Set([...this.busy, ...(this.sessionID ? [this.sessionID] : [])])
      await Promise.all([...sessions].map((s) => this.approvePending(s)))
    }
    this.post({
      toast: on
        ? 'Auto-approve is on: this chat and its subagents are allowed what they ask, also with VS Code closed. Deny rules still apply.'
        : 'Auto-approve is off.',
    })
  }

  /** @param {string} session */
  async notifyPermission(session) {
    if (this.view?.visible && session === this.sessionID) return
    let requests = []
    try {
      requests = await this.api.permissions(session)
    } catch {
      return
    }
    for (const request of requests) {
      if (this.notified.has(request.id)) continue
      this.notified.add(request.id)
      const title = this.sessions.find((s) => s.id === session)?.title || 'a session'
      const what = [request.action, ...(request.resources || []).slice(0, 2)].filter(Boolean).join(' ')
      void vscode.window
        .showWarningMessage(`OpenCode wants to ${what} (${title}).`, 'Allow once', 'Always', 'Deny', 'Open chat')
        .then(async (choice) => {
          if (!choice) return
          if (choice === 'Open chat') {
            if (session !== this.sessionID) await this.select(session)
            return void vscode.commands.executeCommand('osbOpencode.focusChat')
          }
          const decision = choice === 'Allow once' ? 'once' : choice === 'Always' ? 'always' : 'reject'
          await this.guard(() => this.api.replyPermission(session, request.id, decision))
          this.schedule({ requests: true }, 50)
        })
    }
  }

  /** @param {() => Promise<unknown>} work */
  async guard(work) {
    try {
      await work()
      return true
    } catch (error) {
      const message = describe(error)
      this.post({ toast: message })
      return false
    }
  }

  /** @param {string} id */
  async select(id) {
    if (!this.sessions.some((s) => s.id === id)) return
    this.trail = []
    await this.show(id)
  }

  /** Shows a session (top-level or a subagent) in the chat. @param {string} id */
  async show(id) {
    this.draft = false
    this.sessionID = id
    this.drafts = []
    this.goal = null
    this.subagents = []
    this.revert = undefined
    this.usage = null
    this.todos = []
    this.inbox = []
    await this.context.workspaceState.update('osbOpencode.session', id)
    if (this.autoApprove) void this.api.setAutoApprove(id, true).catch(() => undefined)
    await this.refresh({ messages: true, requests: true })
  }

  /** Opens a subagent's own transcript; "Back" returns to the parent. @param {string} id */
  async openSubagent(id) {
    if (!/^ses[\w-]{1,200}$/.test(id) || id === this.sessionID) return
    const parent = this.sessionID
    if (!parent) return
    const known = this.subagents.find((s) => s.id === id)
    const info = known ? null : await this.api.session(id).catch(() => null)
    if (!known && !info) return this.post({ toast: 'That subagent session no longer exists.' })
    const title = this.sessions.find((s) => s.id === parent)?.title || this.trail.at(-1)?.title || 'Chat'
    this.trail = [...this.trail, { id: parent, title: this.title || title }].slice(-10)
    this.title = known?.title || info?.title || 'Subagent'
    await this.show(id)
  }

  /** Back from a subagent to the session that started it. */
  async back() {
    const previous = this.trail.at(-1)
    if (!previous) return
    this.trail = this.trail.slice(0, -1)
    this.title = this.trail.length ? previous.title : ''
    await this.show(previous.id)
  }

  /**
   * Starts a new chat. The session is created with the first message, so pressing
   * "New chat" several times never leaves a pile of empty "Untitled" sessions.
   */
  async newSession() {
    this.draft = true
    this.sessionID = undefined
    this.trail = []
    this.title = ''
    this.goal = null
    this.subagents = []
    this.messages = []
    this.drafts = []
    this.permissions = []
    this.forms = []
    this.revert = undefined
    this.usage = null
    this.todos = []
    this.inbox = []
    this.selection = { agent: this.selection.agent, model: this.selection.model }
    await this.context.workspaceState.update('osbOpencode.session', undefined)
    this.updateStatus()
    this.post({ focus: true })
  }

  async stop() {
    if (this.sessionID) await this.guard(() => this.api.interrupt(/** @type {string} */ (this.sessionID)))
  }

  /** Deletes a session (the current one by default) after a modal confirmation. @param {string} [id] */
  async deleteSession(id = this.sessionID) {
    const session = this.sessions.find((s) => s.id === id)
    if (!id || !session) return void vscode.window.showInformationMessage('No session to delete.')
    const choice = await vscode.window.showWarningMessage(
      `Delete the session "${session.title || 'Untitled'}"?`,
      { modal: true, detail: 'Its messages are removed from OpenCode. This cannot be undone.' },
      'Delete',
    )
    if (choice !== 'Delete') return
    if (!(await this.guard(() => this.api.deleteSession(id)))) return
    this.sessions = this.sessions.filter((s) => s.id !== id)
    if (this.sessionID === id) {
      this.sessionID = this.sessions[0]?.id
      this.drafts = []
      await this.context.workspaceState.update('osbOpencode.session', this.sessionID)
    }
    await this.refresh({ sessions: true, messages: true, requests: true })
  }

  /**
   * What this chat changed (not the whole repository): a pick list of files with
   * +/- counts; choosing one opens the file, "All changes" opens the combined patch.
   */
  async showSessionChanges() {
    const id = this.sessionID
    if (!id) return
    let diffs = []
    try {
      diffs = await this.api.sessionDiff(id)
    } catch (error) {
      return this.post({ toast: `Could not load the changes: ${describe(error)}` })
    }
    if (!diffs.length) return void vscode.window.showInformationMessage('This chat has not changed any files.')
    const ALL = '__all__'
    const pick = await vscode.window.showQuickPick(
      [
        { label: '$(diff) All changes', description: `${diffs.length} file${diffs.length === 1 ? '' : 's'}`, file: ALL },
        ...diffs.slice(0, 500).map((d) => ({
          label: `${d.status === 'added' ? '$(diff-added)' : d.status === 'deleted' ? '$(diff-removed)' : '$(diff-modified)'} ${d.file}`,
          description: `+${d.additions ?? 0} −${d.deletions ?? 0}`,
          file: d.file,
        })),
      ],
      { title: 'Changes made in this chat', matchOnDescription: true },
    )
    if (!pick) return
    if (pick.file === ALL) {
      const patch = diffs.map((d) => d.patch || `# ${d.file}: ${d.status}`).join('\n')
      const doc = await vscode.workspace.openTextDocument({ language: 'diff', content: patch })
      return void vscode.window.showTextDocument(doc, { preview: true })
    }
    const full = path.resolve(this.config.workspace, pick.file)
    if (!this.relative(full)) return
    const diff = diffs.find((d) => d.file === pick.file)
    if (diff?.status === 'deleted') {
      const doc = await vscode.workspace.openTextDocument({ language: 'diff', content: diff.patch || `${pick.file} was deleted` })
      return void vscode.window.showTextDocument(doc, { preview: true })
    }
    try {
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(full)), { preview: true })
    } catch (error) {
      this.post({ toast: `Could not open ${pick.file}: ${describe(error)}` })
    }
  }

  /**
   * This chat's own permission rules (on top of the agent's; the last matching rule wins):
   * list them, add one (action, resource pattern, allow/ask/deny), remove one, or clear all.
   */
  async editSessionPermissions() {
    const id = this.sessionID
    if (!id) return
    const EFFECTS = /** @type {const} */ (['allow', 'ask', 'deny'])
    for (;;) {
      let info
      try {
        info = await this.api.session(id)
      } catch (error) {
        return this.post({ toast: `Could not load the chat: ${describe(error)}` })
      }
      /** @type {{ action: string, resource: string, effect: 'allow' | 'deny' | 'ask' }[]} */
      const rules = (Array.isArray(info?.permissions) ? info.permissions : []).filter(
        (r) => r && typeof r.action === 'string' && typeof r.resource === 'string' && EFFECTS.includes(r.effect),
      )
      const pick = await vscode.window.showQuickPick(
        [
          { label: '$(add) Add a rule…', value: 'add' },
          ...(rules.length ? [{ label: '$(clear-all) Remove all rules', value: 'clear' }] : []),
          ...rules.map((r, i) => ({ label: `$(trash) ${r.effect.toUpperCase()}  ${r.action}  ${r.resource}`, description: `rule ${i + 1}, click to remove`, value: String(i) })),
        ],
        {
          title: 'Permissions for this chat',
          placeHolder: rules.length ? 'Later rules win over earlier ones and over the agent' : 'No rules: the agent and config decide',
        },
      )
      if (!pick) return
      let next = rules
      if (pick.value === 'add') {
        const action = await vscode.window.showInputBox({
          title: 'Action',
          prompt: 'A tool or permission name: edit, read, bash, webfetch, external_directory… (* for all)',
          value: 'edit',
          validateInput: (v) => (/^[\w.*:-]{1,100}$/.test(v.trim()) ? undefined : 'Letters, digits, . _ : - and * only'),
        })
        if (!action) continue
        const resource = await vscode.window.showInputBox({
          title: 'Resource',
          prompt: 'What it applies to: a path or command pattern, * for everything (e.g. src/**, git *)',
          value: '*',
          validateInput: (v) => (v.trim() && v.length <= 500 ? undefined : 'Enter a pattern (at most 500 characters)'),
        })
        if (!resource) continue
        const effect = await vscode.window.showQuickPick(
          EFFECTS.map((e) => ({ label: e, description: e === 'allow' ? 'run without asking' : e === 'ask' ? 'ask every time' : 'never allow' })),
          { title: `${action.trim()} ${resource.trim()}` },
        )
        if (!effect) continue
        next = [...rules, { action: action.trim(), resource: resource.trim(), effect: /** @type {any} */ (effect.label) }]
      } else if (pick.value === 'clear') {
        next = []
      } else {
        next = rules.filter((_, i) => String(i) !== pick.value)
      }
      if (!(await this.guard(() => this.api.setSessionPermissions(id, next.slice(0, 200))))) return
    }
  }

  /** Archives the open chat: it leaves the list but stays in OpenCode. */
  async archiveSession() {
    const id = this.sessionID
    if (!id || this.trail.length) return
    if (this.busy.has(id)) return this.post({ toast: 'Wait for the reply to finish first.' })
    if (!(await this.guard(() => this.api.archiveSession(id)))) return
    this.sessions = this.sessions.filter((s) => s.id !== id)
    this.sessionID = this.sessions[0]?.id
    this.drafts = []
    await this.context.workspaceState.update('osbOpencode.session', this.sessionID)
    await this.refresh({ sessions: true, messages: true, requests: true })
    this.post({ toast: 'Chat archived. Restore it from Archived sessions in the OSB dashboard.' })
  }

  /** Renames a session (the current one by default). @param {string} [id] */
  async renameSession(id = this.sessionID) {
    const session = this.sessions.find((s) => s.id === id)
    if (!id || !session) return
    const title = await vscode.window.showInputBox({
      title: 'Rename chat',
      value: session.title || '',
      prompt: 'A short name for this chat',
      validateInput: (v) => (v.trim() ? (v.length > 200 ? 'At most 200 characters' : undefined) : 'Enter a name'),
    })
    if (!title?.trim()) return
    if (await this.guard(() => this.api.renameSession(id, title.trim()))) {
      session.title = title.trim()
      this.post()
    }
  }

  /** Deletes every chat without messages ("Untitled" leftovers), after one confirmation. */
  async deleteEmptySessions() {
    const untitled = this.sessions.filter((s) => s.id !== this.sessionID && (!s.title || /^(Untitled|New session)/i.test(s.title)))
    const empty = []
    for (const s of untitled.slice(0, 50)) {
      const raw = await this.api.messages(s.id).catch(() => null)
      if (raw && raw.length === 0) empty.push(s)
    }
    if (!empty.length) return void vscode.window.showInformationMessage('No empty chats to delete.')
    const choice = await vscode.window.showWarningMessage(
      `Delete ${empty.length} empty chat${empty.length === 1 ? '' : 's'}?`,
      { modal: true, detail: 'Only chats without any message are removed.' },
      'Delete',
    )
    if (choice !== 'Delete') return
    for (const s of empty) await this.guard(() => this.api.deleteSession(s.id))
    await this.refresh({ sessions: true })
  }

  /** Lets the user pick the folder OpenCode works in: a known project, the default, or any folder. */
  async switchWorkspace() {
    /** @type {{ label: string, description?: string, detail?: string, directory?: string, browse?: boolean }[]} */
    const items = []
    const seen = new Set()
    const add = (/** @type {string} */ directory, /** @type {string} */ label, /** @type {string} */ detail) => {
      if (seen.has(directory)) return
      seen.add(directory)
      items.push({
        label: `${directory === this.config.workspace ? '$(check) ' : '$(folder) '}${label}`,
        description: directory,
        detail,
        directory,
      })
    }
    add(this.defaultWorkspace, path.basename(this.defaultWorkspace) || this.defaultWorkspace, 'Sandbox workspace')
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      if (folder.uri.scheme === 'file') add(folder.uri.fsPath, folder.name, 'Open in VS Code')
    }
    try {
      for (const project of await this.api.projects()) {
        add(project.directory, project.name || path.basename(project.directory) || project.directory, 'OpenCode project')
      }
    } catch (error) {
      this.post({ toast: `Could not list projects: ${describe(error)}` })
    }
    items.push({ label: '$(folder-opened) Choose a folderâ€¦', browse: true })
    const pick = await vscode.window.showQuickPick(items, {
      title: 'OpenCode workspace',
      placeHolder: `Now: ${this.config.workspace}`,
      matchOnDescription: true,
    })
    if (!pick) return
    let directory = pick.directory
    if (pick.browse) {
      const chosen = await vscode.window.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        defaultUri: vscode.Uri.file(this.config.workspace),
        openLabel: 'Use as workspace',
      })
      directory = chosen?.[0]?.scheme === 'file' ? chosen[0].fsPath : undefined
    }
    if (!directory || directory === this.config.workspace) return
    await this.setWorkspace(directory)
    const open = vscode.workspace.workspaceFolders?.some((f) => f.uri.fsPath === directory)
    if (!open) {
      const choice = await vscode.window.showInformationMessage(
        `OpenCode now works in ${directory}. Open it in VS Code too?`,
        'Open folder',
        'Not now',
      )
      if (choice === 'Open folder') await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(directory))
    }
  }

  /** @param {string} directory */
  async setWorkspace(directory) {
    this.config = { ...this.config, workspace: directory }
    this.api.directory = directory
    if (this.view) this.view.description = path.basename(directory) || directory
    await this.context.globalState.update(WORKSPACE_KEY, directory === this.defaultWorkspace ? undefined : directory)
    this.sessionID = undefined
    this.trail = []
    this.title = ''
    this.sessions = []
    this.messages = []
    this.drafts = []
    this.context_ = []
    await this.context.workspaceState.update('osbOpencode.session', undefined)
    await this.refresh({ all: true })
  }

  /** Opens a report of the workspace's OpenCode config: files, plugins, MCP servers, problems. */
  async checkConfig() {
    const [configs, plugins, mcp] = await Promise.all([
      this.api.config().catch((error) => ({ error: describe(error) })),
      this.api.plugins().catch((error) => ({ error: describe(error) })),
      this.api.mcp().catch((error) => ({ error: describe(error) })),
    ])
    const list = (/** @type {any} */ value) => (Array.isArray(value) ? value : [])
    const { summary, problems } = configHealth({ configs: list(configs), plugins: list(plugins), mcp: list(mcp) })
    const errors = [configs, plugins, mcp].filter((v) => v && !Array.isArray(v) && v.error).map((v) => v.error)
    const lines = [
      `# OpenCode config check`,
      '',
      `Workspace: \`${this.config.workspace}\``,
      '',
      `${summary}.`,
      '',
      ...(errors.length || problems.length
        ? ['## Problems', '', ...[...errors, ...problems].map((p) => `- ${p}`), '']
        : ['No problems found.', '']),
      '## Plugins',
      '',
      ...list(plugins).filter((p) => p?.source?.type !== 'builtin').map(
        (p) =>
          `- \`${p.id || p.source?.target || p.source?.path || p.source?.type}\`: ${p.state?.status ?? '?'}` +
          `${p.features?.gui ? ' (GUI)' : ''}${p.state?.error ? ` â€” ${p.state.error}` : ''}`,
      ),
      '',
      '## MCP servers',
      '',
      ...(list(mcp).length
        ? list(mcp).map((m) => `- \`${m.name}\`: ${m.status?.status ?? m.status ?? '?'}${m.status?.error ? ` â€” ${m.status.error}` : ''}`)
        : ['None.']),
      '',
      '## Config files (lowest to highest priority, secrets hidden)',
      '',
    ]
    for (const entry of list(configs)) {
      if (entry?.type === 'directory') {
        lines.push(`### Folder \`${entry.path}\``, '')
        continue
      }
      lines.push(`### ${entry?.path ? `\`${entry.path}\`` : 'Built-in or environment'}`, '', '```json', JSON.stringify(redactConfig(entry?.info ?? {}), null, 2), '```', '')
    }
    const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: lines.join('\n') })
    await vscode.window.showTextDocument(doc, { preview: true })
  }

  /** The active editor as context: its file, plus the selection when there is one. */
  currentFile() {
    const editor = vscode.window.activeTextEditor
    if (!editor || editor.document.uri.scheme !== 'file') return undefined
    const rel = this.relative(editor.document.uri.fsPath)
    if (!rel) return undefined
    const sel = editor.selection
    if (sel && !sel.isEmpty) {
      return { id: 'current', path: rel, startLine: sel.start.line + 1, endLine: sel.end.line + 1, label: `${rel}:${sel.start.line + 1}-${sel.end.line + 1}` }
    }
    return { id: 'current', path: rel, label: rel }
  }

  /** Workspace-relative path, or undefined outside the workspace. @param {string} file */
  relative(file) {
    const rel = path.relative(this.config.workspace, file)
    return !rel || rel.startsWith('..') || path.isAbsolute(rel) ? undefined : rel.split(path.sep).join('/')
  }

  /** Sends a prompt; on failure the webview gets a toast. @param {string} text */
  async send(text) {
    text = text.trim()
    if (!text || text.length > 60_000) {
      this.post({ toast: text ? 'The message is too long.' : 'Type a message first.' })
      return false
    }
    let id = this.sessionID
    if (!id) {
      const created = await this.api.createSession().catch((error) => {
        this.post({ toast: describe(error) })
        return null
      })
      if (!created) return false
      this.sessions = [created, ...this.sessions]
      id = created.id
      this.sessionID = id
      this.draft = false
      await this.context.workspaceState.update('osbOpencode.session', id)
      if (this.autoApprove) await this.api.setAutoApprove(id, true).catch(() => undefined)
      // Agent and model picked while the chat was still a draft.
      const { agent, model } = this.selection
      if (agent && this.agents.some((a) => a.id === agent)) await this.api.switchAgent(id, agent).catch(() => undefined)
      const picked = model && this.models.models.find((m) => m.providerID === model.providerID && m.id === model.id)
      if (picked && (model.variant || !this.models.default || picked.id !== this.models.default.id || picked.providerID !== this.models.default.providerID)) {
        await this.api.switchModel(id, { ...picked, variant: model.variant }).catch(() => undefined)
      }
    }
    // Pasted or dropped images go along as data: URLs.
    const images = this.attachments.map((a) => ({ uri: a.uri, name: a.name }))
    const items = [...this.context_]
    if (this.useCurrentFile) {
      const current = this.currentFile()
      const editor = vscode.window.activeTextEditor
      if (current && editor) {
        if (current.startLine) {
          items.unshift({ ...current, code: editor.document.getText(editor.selection), language: editor.document.languageId })
        } else if (!items.some((i) => i.path === current.path && i.file)) {
          items.unshift({ id: 'current', path: current.path, file: true })
        }
      }
    }
    const delivery = this.busy.has(id) ? 'steer' : undefined
    // `!command` runs in the session's shell, like OpenCode's shell mode.
    if (text.startsWith('!') && text.slice(1).trim()) {
      if (this.busy.has(id)) {
        this.post({ toast: 'Wait for the reply to finish before running a command.' })
        return false
      }
      const command = text.slice(1).trim()
      this.busy.add(id)
      this.updateStatus()
      this.post({ sent: true })
      const ran = await this.guard(() => this.api.shell(/** @type {string} */ (id), command))
      this.busy.delete(id)
      this.updateStatus()
      this.schedule({ messages: true, vcs: true }, 100)
      return ran && 'shell'
    }
    let slash = parseSlashCommand(text, this.commands)
    // An unknown `/word` may be a command that loaded after the last refresh.
    if (!slash && /^\s*\/[\w.:-]+(\s|$)/.test(text)) {
      this.commands = await this.api.commands().catch(() => this.commands)
      slash = parseSlashCommand(text, this.commands)
    }
    let ok
    if (slash) {
      // `/goal â€¦`, `/review`, skills, MCP prompts: OpenCode runs the command.
      // Attached files go along; their @mentions are positions in `text`.
      const built = buildPrompt(slash.text, items)
      const files = built.mentions.map((m) => ({
        uri: pathToFileURL(path.join(this.config.workspace, m.path)).href,
        name: m.path,
        mention: { start: m.start, end: m.end, text: m.text },
      }))
      const agents = agentMentions(built.text, this.allAgents)
      ok = await this.guard(() => this.api.command(/** @type {string} */ (id), slash.name, built.text, { delivery, files: [...files, ...images], agents }))
      if (ok && slash.name === 'goal') this.schedule({ messages: true }, 400)
    } else {
      const built = buildPrompt(text, items)
      const files = built.mentions.map((m) => ({
        uri: pathToFileURL(path.join(this.config.workspace, m.path)).href,
        name: m.path,
        mention: { start: m.start, end: m.end, text: m.text },
      }))
      // @explore, @generalâ€¦: suggests the agent to the model (a subagent).
      const agents = agentMentions(built.text, this.allAgents)
      ok = await this.guard(() => this.api.prompt(/** @type {string} */ (id), built.text, { delivery, files: [...files, ...images], agents }))
    }
    if (ok) {
      this.context_ = []
      this.attachments = []
      this.busy.add(id)
      this.updateStatus()
      this.schedule({ messages: true }, 150)
    }
    return ok
  }

  /**
   * Adds a pasted or dropped image. The webview sends a data: URL; only images up to
   * MAX_ATTACHMENT are kept, at most 8 per message.
   * @param {unknown} name @param {unknown} uri
   */
  attach(name, uri) {
    const match = typeof uri === 'string' ? /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(uri) : null
    if (!match) return this.post({ toast: 'Only PNG, JPEG, GIF and WebP images can be attached.' })
    const size = Math.floor((match[2].length * 3) / 4)
    if (size > MAX_ATTACHMENT) return this.post({ toast: 'That image is larger than 10 MB.' })
    if (this.attachments.length >= 8) return this.post({ toast: 'At most 8 images per message.' })
    const clean = typeof name === 'string' ? name.replace(/[^\w.() -]/g, '').slice(0, 80) : ''
    this.attachments = [...this.attachments, { id: crypto.randomUUID(), name: clean || `image.${match[1].split('/')[1]}`, mime: match[1], uri, size }]
    this.post()
  }

  /** Forks the chat (from before `messageID`, or all of it) and opens the copy. @param {string} [messageID] */
  async forkSession(messageID) {
    const id = this.sessionID
    if (!id) return
    let created
    if (!(await this.guard(async () => (created = await this.api.fork(id, messageID))))) return
    if (!created?.id) return
    this.sessions = [created, ...this.sessions.filter((s) => s.id !== created.id)]
    this.trail = []
    this.title = ''
    await this.show(created.id)
    this.schedule({ sessions: true }, 100)
    this.post({ toast: 'Forked into a new chat.' })
  }

  /** Undo from a user message: hides it and what followed and restores the files. @param {string} messageID */
  async revertTo(messageID) {
    const id = this.sessionID
    if (!id || this.busy.has(id)) return this.post({ toast: 'Wait for the reply to finish first.' })
    const message = this.messages.find((m) => m.id === messageID && m.role === 'user')
    if (!message) return
    if (!(await this.guard(() => this.api.revertStage(id, messageID)))) return
    this.revert = messageID
    // Like OpenCode: the undone prompt comes back to the composer.
    this.post({ restore: message.text })
    this.schedule({ messages: true, vcs: true }, 100)
  }

  /** Redo (clear) or keep (commit) a staged revert. @param {boolean} commit */
  async finishRevert(commit) {
    const id = this.sessionID
    if (!id || !this.revert) return
    if (!(await this.guard(() => (commit ? this.api.revertCommit(id) : this.api.revertClear(id))))) return
    this.revert = undefined
    this.schedule({ messages: true, vcs: true }, 100)
  }

  async compactSession() {
    const id = this.sessionID
    if (!id) return
    if (await this.guard(() => this.api.compact(id))) this.schedule({ messages: true }, 300)
  }

  /** @param {{ id: string, path: string, file?: boolean, startLine?: number, endLine?: number, code?: string, language?: string }} item */
  addContext(item) {
    this.context_ = [...this.context_.filter((c) => c.id !== item.id), item].slice(-12)
    this.post()
  }

  /** @param {Record<string, unknown>} [extra] */
  post(extra) {
    this.changedState.fire()
    if (!this.view) return
    const messages = mergeDrafts(this.messages, this.drafts).slice(-200)
    const session = this.sessions.find((s) => s.id === this.sessionID)
    const current = this.useCurrentFile ? this.currentFile() : undefined
    void this.view.webview.postMessage({
      type: 'state',
      connected: this.connected,
      error: this.error,
      sessions: this.sessions.slice(0, 50).map((s) => ({ id: s.id, title: s.title || 'Untitled', updated: s.time?.updated ?? s.time?.created ?? 0, busy: this.busy.has(s.id) })),
      sessionID: this.sessionID,
      title: session?.title || this.title || '',
      commands: this.commands.slice(0, 300),
      mentionAgents: this.allAgents.slice(0, 100),
      goal: this.goal,
      subagents: this.subagents,
      trail: this.trail,
      busy: !!this.sessionID && this.busy.has(this.sessionID),
      messages,
      permissions: this.permissions.map((p) => ({ id: p.id, action: p.action, resources: (p.resources || []).slice(0, 6), message: p.message || '' })),
      forms: this.forms,
      agents: this.agents,
      models: this.models.models.slice(0, 500),
      agent: this.selection.agent,
      model: this.selection.model ?? this.models.default,
      changed: this.changed,
      context: this.context_.map((c) => ({
        id: c.id,
        selection: c.code !== undefined,
        label: c.startLine ? `${c.path}:${c.startLine}${c.endLine !== c.startLine ? `-${c.endLine}` : ''}` : c.path,
      })),
      currentFile: current?.label ?? '',
      useCurrentFile: this.useCurrentFile,
      workspace: this.config.workspace,
      workspaceName: path.basename(this.config.workspace) || this.config.workspace,
      draft: !this.sessionID,
      autoApprove: this.autoApprove,
      revert: this.revert,
      usage: this.usage,
      todos: this.todos,
      inbox: this.inbox,
      attachments: this.attachments.map((a) => ({ id: a.id, name: a.name, size: a.size })),
      ...extra,
    })
  }

  /** @param {any} message */
  async onMessage(message) {
    if (!message || typeof message !== 'object' || typeof message.type !== 'string') return
    const str = (v, max = 512) => (typeof v === 'string' && v.length <= max ? v : undefined)
    switch (message.type) {
      case 'ready':
        this.post()
        if (!this.messages.length) void this.refresh({ all: true })
        return
      case 'retry':
        return void this.refresh({ all: true })
      case 'select': {
        const id = str(message.sessionID, 256)
        if (id) await this.select(id)
        return
      }
      case 'new':
        return void this.newSession()
      case 'subagent': {
        const id = str(message.sessionID, 256)
        if (id) await this.openSubagent(id)
        return
      }
      case 'back':
        return void this.back()
      case 'goal': {
        // Pause, resume or clear the goal, as the TUI's goal dialog does.
        const action = ['pause', 'resume', 'clear'].includes(message.action) ? message.action : undefined
        if (action && this.sessionID) {
          await this.guard(() => this.api.command(/** @type {string} */ (this.sessionID), 'goal', action))
          this.schedule({ messages: true }, 300)
        }
        return
      }
      case 'stop':
        return void this.stop()
      case 'delete':
        return void this.deleteSession(str(message.sessionID, 128))
      case 'workspace':
        return void this.switchWorkspace()
      case 'autoApprove':
        return void this.setAutoApprove(message.on === true)
      case 'rename':
        return void this.renameSession(str(message.sessionID, 128))
      case 'cleanup':
        return void this.deleteEmptySessions()
      case 'checkConfig':
        return void this.checkConfig().catch((error) => this.post({ toast: describe(error) }))
      case 'send': {
        const text = typeof message.text === 'string' ? message.text : ''
        const sent = await this.send(text)
        // Shell commands already cleared the composer when they started.
        if (sent === true) this.post({ sent: true })
        return
      }
      case 'archive':
        return void this.archiveSession()
      case 'inbox': {
        // Steer now, move to the queue, or take back a waiting message.
        const item = this.inbox.find((i) => i.id === message.inboxID)
        const id = this.sessionID
        if (!item || !id) return
        if (message.action === 'cancel') await this.guard(() => this.api.cancelInbox(id, item.id))
        else if (message.action === 'steer' || message.action === 'queue') await this.guard(() => this.api.setInboxDelivery(id, item.id, message.action))
        else return
        this.schedule({ requests: true }, 50)
        return
      }
      case 'sessionChanges':
        return void this.showSessionChanges()
      case 'sessionPermissions':
        return void this.editSessionPermissions()
      case 'agent': {
        const agent = str(message.agent, 128)
        if (agent && this.agents.some((a) => a.id === agent)) {
          // A draft chat keeps the choice for its first message.
          if (!this.sessionID || (await this.guard(() => this.api.switchAgent(/** @type {string} */ (this.sessionID), agent)))) {
            this.selection.agent = agent
            this.post()
          }
        }
        return
      }
      case 'model': {
        const providerID = str(message.providerID, 128)
        const id = str(message.id, 256)
        const model = this.models.models.find((m) => m.providerID === providerID && m.id === id)
        // A variant ("high", "max"â€¦) must be one the model offers; '' is the default.
        const variant = typeof message.variant === 'string' && model?.variants?.includes(message.variant) ? message.variant : undefined
        if (model) {
          const ref = { providerID: model.providerID, id: model.id, ...(variant ? { variant } : {}) }
          if (!this.sessionID || (await this.guard(() => this.api.switchModel(/** @type {string} */ (this.sessionID), ref)))) {
            this.selection.model = ref
            this.post()
          }
        }
        return
      }
      case 'fork':
        return void this.forkSession(str(message.messageID, 128))
      case 'revert': {
        const id = str(message.messageID, 128)
        if (id) await this.revertTo(id)
        return
      }
      case 'redo':
        return void this.finishRevert(false)
      case 'keepRevert':
        return void this.finishRevert(true)
      case 'compact':
        return void this.compactSession()
      case 'attach':
        return this.attach(message.name, str(message.uri, 15_000_000))
      case 'removeAttachment':
        this.attachments = this.attachments.filter((a) => a.id !== message.id)
        return this.post()
      case 'permission': {
        const id = str(message.requestID, 128)
        const decision = ['once', 'always', 'reject'].includes(message.decision) ? message.decision : undefined
        if (id && decision && this.sessionID && this.permissions.some((p) => p.id === id)) {
          await this.guard(() => this.api.replyPermission(/** @type {string} */ (this.sessionID), id, decision))
          this.schedule({ requests: true }, 50)
        }
        return
      }
      case 'form': {
        const form = this.forms.find((f) => f.id === message.formID)
        if (!form || !this.sessionID) return
        if (message.cancel === true) {
          await this.guard(() => this.api.cancelForm(/** @type {string} */ (this.sessionID), form.id))
        } else {
          let answer
          try {
            answer = checkFormAnswer(form, message.answer)
          } catch (error) {
            return this.post({ toast: describe(error) })
          }
          await this.guard(() => this.api.replyForm(/** @type {string} */ (this.sessionID), form.id, answer))
        }
        this.schedule({ requests: true }, 50)
        return
      }
      case 'toggleCurrentFile':
        this.useCurrentFile = !!message.on
        return this.post()
      case 'removeContext':
        this.context_ = this.context_.filter((c) => c.id !== message.id)
        return this.post()
      case 'openFile': {
        const file = str(message.path, 4096)
        if (!file) return
        const full = path.resolve(this.config.workspace, file)
        if (!this.relative(full)) return
        try {
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(full))
          await vscode.window.showTextDocument(doc, { preview: true })
        } catch (error) {
          this.post({ toast: `Could not open ${file}: ${describe(error)}` })
        }
        return
      }
      case 'openLink': {
        const url = str(message.url, 2048)
        if (url && /^(https?:|mailto:)/i.test(url)) void vscode.env.openExternal(vscode.Uri.parse(url))
        return
      }
      case 'copy': {
        const text = str(message.text, 1_000_000)
        if (text !== undefined) await vscode.env.clipboard.writeText(text)
        return
      }
      case 'changes':
        return void vscode.commands.executeCommand('workbench.view.scm')
    }
  }

  /** @param {vscode.WebviewView} view */
  resolveWebviewView(view) {
    this.view = view
    view.description = path.basename(this.config.workspace) || this.config.workspace
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media')
    view.webview.options = { enableScripts: true, localResourceRoots: [media] }
    view.webview.html = html(view.webview, media)
    view.webview.onDidReceiveMessage((message) => void this.onMessage(message), null, this.context.subscriptions)
    view.onDidChangeVisibility(() => view.visible && this.post(), null, this.context.subscriptions)
    view.onDidDispose(() => (this.view = undefined), null, this.context.subscriptions)
  }
}

/** @param {unknown} error */
function describe(error) {
  if (error instanceof Error) {
    const cause = /** @type {any} */ (error).cause
    if (cause?.code === 'ECONNREFUSED') return 'OpenCode is not reachable yet. It may still be starting.'
    return error.message
  }
  return String(error)
}

/** @param {vscode.Webview} webview @param {vscode.Uri} media */
function html(webview, media) {
  const nonce = crypto.randomBytes(16).toString('base64')
  const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'chat.css'))
  const md = webview.asWebviewUri(vscode.Uri.joinPath(media, 'markdown.js'))
  const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'chat.js'))
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>OpenCode</title>
</head>
<body>
<div id="app" class="app" data-state="loading"></div>
<script nonce="${nonce}" src="${md}"></script>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`
}

/** @param {vscode.ExtensionContext} context */
async function activate(context) {
  const config = await loadConfig()
  const chat = new Chat(context, config)
  const plugins = new PluginsView(context, chat)
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('osbOpencode.chat', chat, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider('osbOpencode.plugins', plugins, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('osbOpencode.focusChat', () => vscode.commands.executeCommand('osbOpencode.chat.focus')),
    vscode.commands.registerCommand('osbOpencode.newSession', async () => {
      await vscode.commands.executeCommand('osbOpencode.chat.focus')
      await chat.newSession()
    }),
    vscode.commands.registerCommand('osbOpencode.stop', () => chat.stop()),
    vscode.commands.registerCommand('osbOpencode.deleteSession', () => chat.deleteSession()),
    vscode.commands.registerCommand('osbOpencode.switchWorkspace', () => chat.switchWorkspace()),
    vscode.commands.registerCommand('osbOpencode.checkConfig', () =>
      chat.checkConfig().catch((error) => vscode.window.showErrorMessage(`Config check failed: ${describe(error)}`)),
    ),
    vscode.commands.registerCommand('osbOpencode.askSelection', async () => {
      const editor = vscode.window.activeTextEditor
      if (!editor || editor.selection.isEmpty) return
      const rel = chat.relative(editor.document.uri.fsPath) ?? path.basename(editor.document.uri.fsPath)
      const sel = editor.selection
      chat.addContext({
        id: `sel:${rel}:${sel.start.line}:${sel.end.line}`,
        path: rel,
        startLine: sel.start.line + 1,
        endLine: sel.end.line + 1,
        code: editor.document.getText(sel),
        language: editor.document.languageId,
      })
      await vscode.commands.executeCommand('osbOpencode.chat.focus')
      chat.post({ focus: true })
    }),
    vscode.commands.registerCommand('osbOpencode.addFile', async (uri, selected) => {
      const uris = Array.isArray(selected) && selected.length ? selected : uri ? [uri] : []
      for (const item of uris) {
        if (!(item instanceof vscode.Uri) || item.scheme !== 'file') continue
        const rel = chat.relative(item.fsPath)
        if (rel) chat.addContext({ id: `file:${rel}`, path: rel, file: true })
      }
      await vscode.commands.executeCommand('osbOpencode.chat.focus')
      chat.post({ focus: true })
    }),
    vscode.window.onDidChangeActiveTextEditor(() => chat.post()),
    vscode.window.onDidChangeTextEditorSelection((event) => {
      if (event.textEditor === vscode.window.activeTextEditor) chat.post()
    }),
  )
  chat.start()

  // Open the chat once in each browser, so it takes the right side bar (where Copilot's chat
  // would be) without the user hunting for it. Later layouts are the user's.
  if (!context.globalState.get('osbOpencode.shownOnce')) {
    void context.globalState.update('osbOpencode.shownOnce', true)
    void vscode.commands.executeCommand('osbOpencode.chat.focus').then(undefined, () => {})
  }

  if (config.manager?.url && config.manager.token) {
    const sync = new SettingsSync(context, config.manager)
    context.subscriptions.push(
      vscode.commands.registerCommand('osbOpencode.syncNow', async () => {
        await sync.tick()
        sync.log.show(true)
      }),
      vscode.commands.registerCommand('osbOpencode.syncLog', () => sync.log.show(true)),
    )
    sync.start()
  } else {
    const unavailable = () => vscode.window.showInformationMessage('Settings sync runs only in OSB sandboxes.')
    context.subscriptions.push(
      vscode.commands.registerCommand('osbOpencode.syncNow', unavailable),
      vscode.commands.registerCommand('osbOpencode.syncLog', unavailable),
    )
  }
}

function deactivate() {}

module.exports = { activate, deactivate, loadConfig }
