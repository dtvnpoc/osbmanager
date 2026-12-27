// @ts-check
// OpenCode 2.6.7 HTTP client for the sandbox's own server (no VS Code dependency).
'use strict'

const { SseParser } = require('./lib')

class HttpError extends Error {
  /** @param {number} status @param {string} message */
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

class OpenCode {
  /** @param {{ url: string, password: string, directory: string }} options */
  constructor(options) {
    this.url = options.url.replace(/\/+$/, '')
    this.directory = options.directory
    this.auth = 'Basic ' + Buffer.from(`opencode:${options.password}`).toString('base64')
  }

  /**
   * @param {string} method
   * @param {string} path
   * @param {unknown} [body]
   * @param {number} [timeout]
   */
  async request(method, path, body, timeout = 30_000) {
    const res = await fetch(this.url + path, {
      method,
      headers: {
        authorization: this.auth,
        'x-opencode-directory': this.directory,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
    })
    const text = await res.text()
    if (!res.ok) {
      let message = `OpenCode answered ${res.status}`
      try {
        const parsed = JSON.parse(text)
        if (parsed && typeof parsed.message === 'string') message = parsed.message
      } catch {
        // keep the status message
      }
      throw new HttpError(res.status, message)
    }
    return text ? JSON.parse(text) : null
  }

  location() {
    return `location[directory]=${encodeURIComponent(this.directory)}`
  }

  /** Projects OpenCode knows, as `{ id, name, directory }`. */
  async projects() {
    const page = await this.request('GET', '/api/project')
    const list = Array.isArray(page) ? page : (page?.data ?? [])
    return list
      .filter((p) => p && typeof p.canonical === 'string')
      .map((p) => ({ id: String(p.id), name: typeof p.name === 'string' && p.name ? p.name : '', directory: p.canonical }))
  }

  /** @param {string} id */
  async deleteSession(id) {
    return this.request('DELETE', `/api/session/${encodeURIComponent(id)}`)
  }

  /** @param {string} id @param {string} title */
  async renameSession(id, title) {
    return this.request('PATCH', `/api/session/${encodeURIComponent(id)}`, { title })
  }

  /** The resolved config for the workspace. */
  async config() {
    const page = await this.request('GET', `/api/config?${this.location()}`)
    return page && typeof page === 'object' && 'data' in page ? page.data : page
  }

  /** Server plugins and their state. */
  async plugins() {
    const page = await this.request('GET', `/api/plugin?${this.location()}`)
    return Array.isArray(page) ? page : (page?.data ?? [])
  }

  /** MCP servers and their state. */
  async mcp() {
    const page = await this.request('GET', `/api/mcp?${this.location()}`)
    return Array.isArray(page) ? page : (page?.data ?? [])
  }

  /** A GUI plugin's folder (`include=files`). @param {string} id */
  async pluginGui(id) {
    const query = new URLSearchParams({ id, include: 'files' })
    const page = await this.request('GET', `/api/plugin/gui?${this.location()}&${query}`)
    return page && typeof page === 'object' && 'data' in page ? page.data : page
  }

  /**
   * Calls a plugin RPC in `directory` (default: the workspace).
   * @param {string} rpcID @param {string} method @param {unknown} input @param {string} [directory]
   */
  async rpc(rpcID, method, input, directory) {
    const where = `location[directory]=${encodeURIComponent(directory || this.directory)}`
    return this.request('POST', `/api/rpc/${encodeURIComponent(rpcID)}/${encodeURIComponent(method)}?${where}`, {
      input: input ?? {},
    })
  }

  /** Sessions of the workspace, newest first (top-level only). */
  async sessions() {
    // Without `archived` OpenCode lists archived sessions too.
    const query = new URLSearchParams({ directory: this.directory, limit: '50', order: 'desc', archived: 'false' })
    const page = await this.request('GET', `/api/session?${query}`)
    return (page?.data ?? []).filter((s) => !s.parentID)
  }

  /** @param {string} id */
  async session(id) {
    return (await this.request('GET', `/api/session/${encodeURIComponent(id)}`))?.data
  }

  /**
   * Server-side auto-approve (osbplugin 0.2.119+): a flag on the root session's
   * metadata. The plugin allows what that session and its subagents ask, even
   * with VS Code closed; deny rules still deny. Returns the root session id.
   * @param {string} id @param {boolean} on
   */
  async setAutoApprove(id, on) {
    let info = await this.session(id)
    for (let depth = 0; info?.parentID && depth < 16; depth++) info = await this.session(info.parentID)
    if (!info?.id) throw new Error('Session not found')
    const metadata = { ...(info.metadata && typeof info.metadata === 'object' ? info.metadata : {}) }
    if (metadata.osbAutoApprove === true && on) return info.id
    if (on) metadata.osbAutoApprove = true
    else delete metadata.osbAutoApprove
    // OpenCode replaces the whole metadata object.
    await this.request('PATCH', `/api/session/${encodeURIComponent(info.id)}`, { metadata })
    return info.id
  }

  /** @param {string} [title] */
  async createSession(title) {
    const body = { location: { directory: this.directory }, ...(title ? { title } : {}) }
    return (await this.request('POST', '/api/session', body))?.data
  }

  /** Raw messages, newest first (the caller projects them). @param {string} id */
  async messages(id) {
    const page = await this.request('GET', `/api/session/${encodeURIComponent(id)}/message?limit=200`)
    return page?.data ?? []
  }

  /**
   * @param {string} id
   * @param {string} text
   * @param {{ delivery?: 'steer' | 'queue', files?: { uri: string, name: string, mention?: { start: number, end: number, text: string } }[], agents?: { name: string, mention: { start: number, end: number, text: string } }[] }} [options]
   */
  async prompt(id, text, options = {}) {
    return this.request('POST', `/api/session/${encodeURIComponent(id)}/prompt`, {
      text,
      ...(options.delivery ? { delivery: options.delivery } : {}),
      ...(options.files?.length ? { files: options.files } : {}),
      ...(options.agents?.length ? { agents: options.agents } : {}),
    })
  }

  /** @param {string} id */
  async interrupt(id) {
    return this.request('POST', `/api/session/${encodeURIComponent(id)}/interrupt`)
  }

  /** Session ids whose agent is running now. */
  async active() {
    const page = await this.request('GET', '/api/session/active')
    return new Set(Object.keys(page?.data ?? {}))
  }

  /** @param {string} id */
  async permissions(id) {
    return (await this.request('GET', `/api/session/${encodeURIComponent(id)}/permission`))?.data ?? []
  }

  /**
   * @param {string} id
   * @param {string} requestID
   * @param {'once' | 'always' | 'reject'} decision
   */
  async replyPermission(id, requestID, decision) {
    return this.request(
      'POST',
      `/api/session/${encodeURIComponent(id)}/permission/${encodeURIComponent(requestID)}/reply`,
      { decision },
    )
  }

  /** @param {string} id */
  async forms(id) {
    return (await this.request('GET', `/api/session/${encodeURIComponent(id)}/form`))?.data ?? []
  }

  /**
   * @param {string} id
   * @param {string} formID
   * @param {Record<string, string | number | boolean | string[]>} answer
   */
  async replyForm(id, formID, answer) {
    return this.request(
      'POST',
      `/api/session/${encodeURIComponent(id)}/form/${encodeURIComponent(formID)}/reply`,
      { answer },
    )
  }

  /** @param {string} id @param {string} formID */
  async cancelForm(id, formID) {
    return this.request('DELETE', `/api/session/${encodeURIComponent(id)}/form/${encodeURIComponent(formID)}`)
  }

  /** Primary agents the user can pick. */
  async agents() {
    return (await this.allAgents()).filter((a) => a.mode !== 'subagent').map(({ id, name }) => ({ id, name }))
  }

  /** Every visible agent with its mode, for the picker and @mentions. */
  async allAgents() {
    const page = await this.request('GET', `/api/agent?${this.location()}`)
    return (page?.data ?? [])
      .filter((a) => !a.hidden)
      .map((a) => ({ id: a.id, name: a.name || a.id, mode: a.mode || 'primary', description: a.description || '' }))
  }

  /** Slash commands of the workspace (config, plugins, MCP prompts, skills, `/goal`). */
  async commands() {
    const page = await this.request('GET', `/api/command?${this.location()}`)
    return (page?.data ?? [])
      .filter((c) => typeof c?.name === 'string' && c.name)
      .map((c) => ({ name: c.name, description: c.description || '' }))
  }

  /**
   * Runs a slash command in a session.
   * @param {string} id @param {string} name @param {string} text @param {{ delivery?: 'steer' | 'queue', agents?: any[], files?: any[] }} [options]
   */
  async command(id, name, text, options = {}) {
    return this.request('POST', `/api/session/${encodeURIComponent(id)}/command`, {
      name,
      text,
      ...(options.files?.length ? { files: options.files } : {}),
      ...(options.agents?.length ? { agents: options.agents } : {}),
      ...(options.delivery ? { delivery: options.delivery } : {}),
    }, 120_000)
  }

  /** The goal `/goal` set on a session, or null (no goal, or no goal plugin). @param {string} id */
  async goal(id) {
    try {
      const out = await this.rpc('opencode.goal', 'get', { sessionID: id })
      const goal = out?.output ?? out
      return goal && typeof goal === 'object' && typeof goal.objective === 'string' ? goal : null
    } catch {
      return null
    }
  }

  /** Child sessions (subagents) of a session, newest first. @param {string} id */
  async children(id) {
    const query = new URLSearchParams({ parentID: id, limit: '100', order: 'desc' })
    const page = await this.request('GET', `/api/session?${query}`)
    return page?.data ?? []
  }

  /** Enabled chat models, plus the default. */
  async models() {
    const [page, fallback] = await Promise.all([
      this.request('GET', `/api/model?${this.location()}`),
      this.request('GET', `/api/model/default?${this.location()}`).catch(() => null),
    ])
    const models = (page?.data ?? [])
      .filter((m) => m.enabled !== false && (m.type === undefined || m.type === 'chat'))
      .slice(0, 1000)
      .map((m) => ({
        providerID: m.providerID,
        id: m.id,
        name: m.name || m.id,
        variants: (Array.isArray(m.variants) ? m.variants : []).map((v) => v?.id).filter((v) => typeof v === 'string' && v).slice(0, 20),
        images: Array.isArray(m.capabilities?.input) ? m.capabilities.input.includes('image') : undefined,
      }))
    const def = fallback?.data ? { providerID: fallback.data.providerID, id: fallback.data.id } : null
    return { models, default: def }
  }

  /** @param {string} id @param {string} agent */
  async switchAgent(id, agent) {
    return this.request('POST', `/api/session/${encodeURIComponent(id)}/agent`, { agent })
  }

  /** @param {string} id @param {{ providerID: string, id: string, variant?: string }} model */
  async switchModel(id, model) {
    return this.request('POST', `/api/session/${encodeURIComponent(id)}/model`, {
      model: { providerID: model.providerID, id: model.id, ...(model.variant ? { variant: model.variant } : {}) },
    })
  }

  /** A new session with the conversation before `before` (all of it when omitted). @param {string} id @param {string} [before] */
  async fork(id, before) {
    return (await this.request('POST', `/api/session/${encodeURIComponent(id)}/fork`, before ? { before } : {}))?.data
  }

  /** Hides a user message and what came after it, and restores the files (undo). @param {string} id @param {string} messageID */
  async revertStage(id, messageID) {
    return this.request('POST', `/api/session/${encodeURIComponent(id)}/revert/stage`, { messageID })
  }

  /** Brings back what a staged revert hid (redo). @param {string} id */
  async revertClear(id) {
    return this.request('DELETE', `/api/session/${encodeURIComponent(id)}/revert`)
  }

  /** Deletes the reverted messages for good. @param {string} id */
  async revertCommit(id) {
    return this.request('POST', `/api/session/${encodeURIComponent(id)}/revert/commit`)
  }

  /** Runs a shell command in the session (OpenCode's `!command`). @param {string} id @param {string} command */
  async shell(id, command) {
    return this.request('POST', `/api/session/${encodeURIComponent(id)}/shell`, { command }, 300_000)
  }

  /** Messages waiting to be delivered (queued or steering). @param {string} id */
  async inbox(id) {
    return (await this.request('GET', `/api/session/${encodeURIComponent(id)}/inbox`))?.data ?? []
  }

  /** @param {string} id @param {string} inboxID @param {'steer' | 'queue'} delivery */
  async setInboxDelivery(id, inboxID, delivery) {
    return this.request('PATCH', `/api/session/${encodeURIComponent(id)}/inbox/${encodeURIComponent(inboxID)}`, { delivery })
  }

  /** Takes back a message that was not delivered yet. @param {string} id @param {string} inboxID */
  async cancelInbox(id, inboxID) {
    return this.request('DELETE', `/api/session/${encodeURIComponent(id)}/inbox/${encodeURIComponent(inboxID)}`)
  }

  /** Files this session changed: `{ file, additions, deletions, status, patch }`. @param {string} id */
  async sessionDiff(id) {
    return (await this.request('GET', `/api/session/${encodeURIComponent(id)}/diff`, undefined, 60_000))?.data ?? []
  }

  /**
   * Replaces the session's own permission rules (applied after the agent's; last match wins).
   * @param {string} id @param {{ action: string, resource: string, effect: 'allow' | 'deny' | 'ask' }[]} rules
   */
  async setSessionPermissions(id, rules) {
    return this.request('PATCH', `/api/session/${encodeURIComponent(id)}`, { permissions: rules })
  }

  /** Archives a session (hidden from the list, kept). @param {string} id */
  async archiveSession(id) {
    return this.request('PATCH', `/api/session/${encodeURIComponent(id)}`, { archived: true })
  }

  /** Summarizes the conversation so far to free context. @param {string} id */
  async compact(id) {
    return this.request('POST', `/api/session/${encodeURIComponent(id)}/compact`, {}, 120_000)
  }

  /** Context window use: `{ used, limit, measured }`, or null when unknown. @param {string} id */
  async contextUsage(id) {
    const page = await this.request('GET', `/api/experimental/session/${encodeURIComponent(id)}/context/usage?includeText=false&topItems=1`)
    const data = page?.data
    if (!data || typeof data !== 'object' || !data.window) return null
    const measured = Number(data.window.measured) > 0
    return { used: measured ? Number(data.window.measured) : Number(data.estimatedTotal) || 0, limit: Number(data.window.limit) || 0, measured }
  }

  /** Files changed in the workspace (git). */
  async vcsStatus() {
    return (await this.request('GET', `/api/vcs/status?${this.location()}`))?.data ?? []
  }

  /**
   * One event stream for everything. Calls `onEvent` for each event and `onState` with
   * `connected`/`disconnected`; reconnects with backoff until `signal` aborts.
   * No type filter: OpenCode 2.6.7 rejects the whole stream if any listed type is unknown.
   * @param {(event: any) => void} onEvent
   * @param {(state: 'connected' | 'disconnected', error?: unknown) => void} onState
   * @param {AbortSignal} signal
   */
  async stream(onEvent, onState, signal) {
    let wait = 500
    while (!signal.aborted) {
      try {
        const res = await fetch(this.url + '/api/event', {
          headers: { authorization: this.auth, accept: 'text/event-stream' },
          signal,
        })
        if (!res.ok || !res.body) throw new HttpError(res.status, `Event stream answered ${res.status}`)
        onState('connected')
        wait = 500
        const parser = new SseParser()
        const decoder = new TextDecoder()
        for await (const chunk of /** @type {AsyncIterable<Uint8Array>} */ (/** @type {unknown} */ (res.body))) {
          parser.push(decoder.decode(chunk, { stream: true }), onEvent)
        }
        onState('disconnected')
      } catch (error) {
        if (signal.aborted) return
        onState('disconnected', error)
      }
      await new Promise((resolve) => setTimeout(resolve, wait))
      wait = Math.min(wait * 2, 15_000)
    }
  }
}

module.exports = { OpenCode, HttpError }
