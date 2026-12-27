// @ts-check
// Activates the extension against a small VS Code stub and a fake OpenCode server.
'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')

const commands = new Map()
const providers = new Map()
const contexts = new Map()

class Uri {
  /** @param {string} scheme @param {string} p */
  constructor(scheme, p) {
    this.scheme = scheme
    this.path = p
    this.fsPath = p
  }
  /** @param {string} p */
  static file(p) {
    return new Uri('file', p)
  }
  /** @param {Uri} base @param {...string} parts */
  static joinPath(base, ...parts) {
    return new Uri(base.scheme, path.join(base.path, ...parts))
  }
  /** @param {string} s */
  static parse(s) {
    return new Uri('https', s)
  }
  toString() {
    return `${this.scheme}://${this.path}`
  }
}

class EventEmitter {
  constructor() {
    /** @type {Function[]} */
    this.listeners = []
    this.event = (/** @type {Function} */ fn) => {
      this.listeners.push(fn)
      return { dispose: () => (this.listeners = this.listeners.filter((l) => l !== fn)) }
    }
  }
  /** @param {any} [value] */
  fire(value) {
    for (const fn of this.listeners) fn(value)
  }
  dispose() {}
}

const stub = {
  Uri,
  EventEmitter,
  FileType: { File: 1, Directory: 2 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  window: {
    createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
    createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {}, text: '', tooltip: '' }),
    showErrorMessage: async () => undefined,
    registerWebviewViewProvider: (/** @type {string} */ id, /** @type {any} */ provider) => {
      providers.set(id, provider)
      return { dispose() {} }
    },
    showWarningMessage: async () => undefined,
    showInformationMessage: async () => undefined,
    onDidChangeActiveTextEditor: () => ({ dispose() {} }),
    onDidChangeTextEditorSelection: () => ({ dispose() {} }),
    activeTextEditor: undefined,
  },
  workspace: {
    workspaceFolders: undefined,
    getConfiguration: () => ({ get: (/** @type {string} */ _k, /** @type {any} */ d) => d }),
    onDidChangeConfiguration: () => ({ dispose() {} }),
    fs: { readFile: async () => Buffer.from('{}'), writeFile: async () => {}, createDirectory: async () => {} },
  },
  extensions: { all: [], onDidChange: () => ({ dispose() {} }) },
  env: { clipboard: { writeText: async () => {} }, openExternal: async () => true, language: 'en' },
  commands: {
    registerCommand: (/** @type {string} */ id, /** @type {Function} */ fn) => {
      commands.set(id, fn)
      return { dispose() {} }
    },
    executeCommand: async (/** @type {string} */ id, /** @type {any[]} */ ...args) => {
      if (id === 'setContext') contexts.set(args[0], args[1])
    },
  },
}

const originalLoad = /** @type {any} */ (Module)._load
;/** @type {any} */ (Module)._load = function (/** @type {string} */ request, /** @type {any[]} */ ...rest) {
  if (request === 'vscode') return stub
  return originalLoad.call(this, request, ...rest)
}

const { activate } = require('../extension.js')
const manifest = require('../package.json')

/** A fake OpenCode that answers the routes the chat uses, and records prompts. */
function fakeOpenCode() {
  const prompts = []
  const requests = []
  /** @type {string[]} permission requests waiting on ses_1 */
  const pending = []
  /** @type {any[]} */
  const replies = []
  /** @type {any[]} */
  const created = []
  /** @type {any[]} slash commands run */
  const commandsRun = []
  /** @type {{ value: any }} the goal of ses_1 */
  const goal = { value: null }
  /** @type {{ value: string | null }} staged revert of ses_1 */
  const revert = { value: null }
  /** @type {any[]} */
  const forks = []
  /** @type {number[]} */
  const compacted = []
  /** @type {any[]} models switched to */
  const models = []
  /** @type {{ value: any[] }} ses_1's own permission rules */
  const sessionRules = { value: [{ action: 'bash', resource: 'rm *', effect: 'deny' }] }
  /** @type {any[]} waiting messages of ses_1 */
  const inbox = [{ id: 'msg_q', delivery: 'queue', payload: { text: 'after that, run the tests' } }]
  /** @type {any[]} */
  const inboxCalls = []
  /** @type {any[]} */
  const shells = []
  /** @type {any[]} */
  const patches = []
  /** @type {http.ServerResponse[]} open event streams */
  const streams = []
  const emit = (/** @type {any} */ event) => {
    for (const s of streams) s.write(`data: ${JSON.stringify(event)}\n\n`)
  }
  const auth = 'Basic ' + Buffer.from('opencode:pw').toString('base64')
  const server = http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(`${req.method} ${req.url}`)
    if (req.headers.authorization !== auth) {
      res.writeHead(401).end()
      return
    }
    const url = new URL(req.url || '/', 'http://x')
    const json = (/** @type {any} */ value) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    if (url.pathname === '/api/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"type":"server.connected","data":{}}\n\n')
      streams.push(res)
      return
    }
    if (url.pathname === '/api/session' && req.method === 'GET') {
      if (url.searchParams.get('parentID') === 'ses_1') {
        return json({ data: [{ id: 'ses_sub', parentID: 'ses_1', title: 'Explore the repo (@explore subagent)', agent: 'explore', time: { created: 3, updated: 4 } }] })
      }
      if (url.searchParams.get('parentID')) return json({ data: [] })
      return json({ data: [{ id: 'ses_1', title: 'First', time: { created: 1, updated: 2 } }] })
    }
    if (url.pathname === '/api/session/ses_sub' && req.method === 'GET') {
      return json({ data: { id: 'ses_sub', parentID: 'ses_1', title: 'Explore the repo (@explore subagent)' } })
    }
    if (url.pathname === '/api/session/ses_sub/message') {
      return json({ data: [{ id: 'msg_s1', type: 'assistant', time: { created: 5, completed: 6 }, content: [{ type: 'text', text: 'Found 3 files' }] }] })
    }
    if (url.pathname === '/api/command') {
      return json({ location: {}, data: [{ name: 'goal', description: 'Work toward an objective' }, { name: 'review', description: 'Review changes' }] })
    }
    const commandRun = url.pathname.match(/^\/api\/session\/([^/]+)\/command$/)
    if (commandRun) {
      commandsRun.push({ session: commandRun[1], ...JSON.parse(body) })
      return json({ data: { id: 'msg_c' } })
    }
    if (url.pathname === '/api/rpc/opencode.goal/get') {
      const input = JSON.parse(body).input
      return json({ output: input.sessionID === 'ses_1' ? goal.value : null })
    }
    if (url.pathname === '/api/session/ses_1/message') {
      return json({
        data: [
          { id: 'msg_2', type: 'assistant', agent: 'build', model: { id: 'm', providerID: 'p' }, time: { created: 2, completed: 3 }, content: [{ type: 'text', text: 'Hi **there**' }] },
          { id: 'msg_1', type: 'user', time: { created: 1 }, text: 'hello' },
        ],
      })
    }
    if (url.pathname === '/api/session/ses_1/prompt') {
      prompts.push(JSON.parse(body))
      return json({ data: { id: 'msg_3' } })
    }
    if (url.pathname === '/api/session/active') return json({ data: {} })
    if (url.pathname === '/api/session/ses_1' && req.method === 'GET') {
      return json({ data: { id: 'ses_1', title: 'First', permissions: sessionRules.value, ...(revert.value ? { revert: { messageID: revert.value } } : {}) } })
    }
    if (url.pathname === '/api/session/ses_1/fork') {
      forks.push(JSON.parse(body || '{}'))
      return json({ data: { id: 'ses_new', title: 'First (fork)', time: { created: 6, updated: 6 } } })
    }
    if (url.pathname === '/api/session/ses_1/revert/stage') {
      revert.value = JSON.parse(body).messageID
      return json({ data: { messageID: revert.value } })
    }
    if (url.pathname === '/api/session/ses_1/revert' && req.method === 'DELETE') {
      revert.value = null
      return res.writeHead(204).end()
    }
    if (url.pathname === '/api/session/ses_1/compact') {
      compacted.push(1)
      return res.writeHead(204).end()
    }
    if (url.pathname === '/api/experimental/session/ses_1/context/usage') {
      return json({ data: { sessionID: 'ses_1', estimatedTotal: 900, window: { measured: 1500, limit: 2000 }, buckets: [] } })
    }
    if (url.pathname === '/api/session/ses_1/inbox') {
      return json({ data: inbox.map((i) => ({ ...i, sessionID: 'ses_1', type: 'user', time: { created: 1 } })) })
    }
    const inboxItem = url.pathname.match(/^\/api\/session\/ses_1\/inbox\/([^/]+)$/)
    if (inboxItem) {
      inboxCalls.push({ method: req.method, id: inboxItem[1], ...(body ? JSON.parse(body) : {}) })
      const at = inbox.findIndex((i) => i.id === inboxItem[1])
      if (req.method === 'DELETE') inbox.splice(at, 1)
      else inbox[at].delivery = JSON.parse(body).delivery
      return res.writeHead(204).end()
    }
    if (url.pathname === '/api/session/ses_1/diff') {
      return json({ data: [{ file: 'src/a.ts', additions: 2, deletions: 1, status: 'modified', patch: '--- a/src/a.ts\n+++ b/src/a.ts\n@@\n-old\n+new' }] })
    }
    if (url.pathname === '/api/session/ses_1/shell') {
      shells.push(JSON.parse(body))
      return json({ data: { id: 'msg_sh' } })
    }
    if (url.pathname === '/api/session/ses_1' && req.method === 'PATCH') {
      patches.push(JSON.parse(body))
      if (JSON.parse(body).permissions) sessionRules.value = JSON.parse(body).permissions
      return json({ data: { id: 'ses_1' } })
    }
    const switched = url.pathname.match(/^\/api\/session\/([^/]+)\/model$/)
    if (switched) {
      models.push(JSON.parse(body).model)
      return res.writeHead(204).end()
    }
    if (url.pathname === '/api/session/ses_1/permission' && pending.length) {
      return json({ data: pending.map((id) => ({ id, action: 'edit', resources: ['a.txt'] })) })
    }
    const replied = url.pathname.match(/^\/api\/session\/ses_1\/permission\/([^/]+)\/reply$/)
    if (replied) {
      replies.push({ id: replied[1], ...JSON.parse(body) })
      pending.splice(pending.indexOf(replied[1]), 1)
      return res.writeHead(204).end()
    }
    if (url.pathname === '/api/session' && req.method === 'POST') {
      created.push(JSON.parse(body))
      return json({ data: { id: 'ses_new', title: 'New', time: { created: 5, updated: 5 } } })
    }
    if (url.pathname === '/api/session/ses_new/message') return json({ data: [] })
    if (url.pathname === '/api/session/ses_new/prompt') {
      prompts.push({ session: 'ses_new', ...JSON.parse(body) })
      return json({ data: { id: 'msg_9' } })
    }
    if (url.pathname.endsWith('/permission') || url.pathname.endsWith('/form')) return json({ data: [] })
    if (url.pathname === '/api/agent') return json({ data: [{ id: 'build', name: 'Build', mode: 'primary' }, { id: 'general', name: 'General', mode: 'subagent' }] })
    if (url.pathname === '/api/model') return json({ data: [{ id: 'm', providerID: 'p', name: 'M', type: 'chat', enabled: true, variants: [{ id: 'high' }, { id: 'max' }], capabilities: { tools: true, input: ['text', 'image'], output: ['text'] } }] })
    if (url.pathname === '/api/model/default') return json({ data: { id: 'm', providerID: 'p' } })
    if (url.pathname === '/api/vcs/status') return json({ data: [{ file: 'a.txt', additions: 1, deletions: 0, status: 'modified' }] })
    if (url.pathname === '/api/session/ses_1' && req.method === 'DELETE') return res.writeHead(204).end()
    if (url.pathname === '/api/config') {
      return json({ location: {}, data: [{ type: 'document', path: '/root/.config/opencode/opencode.json', info: { provider: { x: { options: { apiKey: 'sk-secret' } } } } }] })
    }
    if (url.pathname === '/api/plugin') {
      return json({ location: {}, data: [{ id: 'wakacode', source: { type: 'package', target: 'wakacode' }, features: { gui: true }, state: { status: 'active' } }] })
    }
    if (url.pathname === '/api/mcp') return json({ location: {}, data: [] })
    if (url.pathname === '/api/rpc/wakacode/status') return json({ output: { ok: 1, directory: url.searchParams.get('location[directory]'), input: JSON.parse(body).input } })
    res.writeHead(404).end()
  })
  return { server, prompts, requests, pending, replies, created, emit, commandsRun, goal, revert, forks, compacted, models, shells, patches, inbox, inboxCalls }
}

test('manifest wires every contributed command and the chat view', () => {
  const contributed = manifest.contributes.commands.map((/** @type {any} */ c) => c.command)
  assert.ok(manifest.contributes.views.osbOpencode.some((/** @type {any} */ v) => v.id === 'osbOpencode.chat' && v.type === 'webview'))
  assert.deepEqual(manifest.extensionKind, ['workspace'])
  for (const file of ['extension.js', 'lib.js', 'api.js', 'sync.js', 'media/chat.js', 'media/chat.css', 'media/markdown.js', 'media/icon.svg']) {
    assert.ok(fs.existsSync(path.join(__dirname, '..', file)), `${file} is shipped`)
  }
  assert.ok(contributed.length >= 7)
})

test('activates, renders the chat and sends prompts with file attachments', async () => {
  const { server, prompts, requests, pending: pendingRef, replies: repliesRef, created: createdRef, emit: emitRef, commandsRun, goal, revert, forks, compacted, models, shells, patches, inboxCalls } = fakeOpenCode()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)))
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'osb-ext-'))
  const workspace = path.join(dir, 'ws')
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true })
  fs.writeFileSync(path.join(workspace, 'src', 'a.ts'), 'export {}\n')
  const config = path.join(dir, 'vscode.json')
  fs.writeFileSync(config, JSON.stringify({ opencode: { url: `http://127.0.0.1:${port}`, password: 'pw' }, workspace }))
  process.env.OSB_VSCODE_CONFIG = config

  /** @type {any[]} */
  const subscriptions = []
  const memento = () => {
    const values = new Map()
    return { get: (/** @type {string} */ k, /** @type {any} */ d) => values.get(k) ?? d, update: async (/** @type {string} */ k, /** @type {any} */ v) => void values.set(k, v) }
  }
  const context = {
    subscriptions,
    extensionUri: Uri.file(path.join(__dirname, '..')),
    globalStorageUri: Uri.file(path.join(dir, 'User', 'globalStorage', 'osb.osb-opencode')),
    workspaceState: memento(),
    globalState: memento(),
  }
  try {
    await activate(context)
    for (const id of manifest.contributes.commands.map((/** @type {any} */ c) => c.command)) {
      assert.ok(commands.has(id), `${id} is registered`)
    }

    // Resolve the webview like VS Code does.
    /** @type {any[]} */
    const posted = []
    /** @type {(message: any) => void} */
    let receive = () => {}
    const webview = {
      options: {},
      html: '',
      cspSource: 'vscode-resource:',
      asWebviewUri: (/** @type {Uri} */ uri) => `vscode-resource:${uri.path.replace(/\\/g, '/')}`,
      postMessage: async (/** @type {any} */ message) => void posted.push(message),
      onDidReceiveMessage: (/** @type {any} */ fn) => {
        receive = fn
        return { dispose() {} }
      },
    }
    const view = { webview, visible: true, onDidChangeVisibility: () => ({ dispose() {} }), onDidDispose: () => ({ dispose() {} }) }
    providers.get('osbOpencode.chat').resolveWebviewView(view)
    assert.match(webview.html, /Content-Security-Policy/)
    assert.match(webview.html, /script-src 'nonce-/)
    assert.doesNotMatch(webview.html, /unsafe-inline|unsafe-eval/)
    const scripts = [...webview.html.matchAll(/<script nonce="[^"]+" src="([^"]+)"/g)].map((m) => path.basename(m[1]))
    assert.deepEqual(scripts, ['markdown.js', 'chat.js'], 'markdown loads before the chat')

    receive({ type: 'ready' })
    const until = async (/** @type {(s: any) => boolean} */ ok) => {
      for (let i = 0; i < 330; i++) {
        const last = posted.filter((m) => m.type === 'state').at(-1)
        if (last && ok(last)) return last
        await new Promise((r) => setTimeout(r, 30))
      }
      throw new Error('state never matched: ' + JSON.stringify(posted.at(-1)).slice(0, 400) + ' log=' + JSON.stringify(requests))
    }
    const state = await until((s) => s.messages.length === 2 && s.agents.length > 0 && s.connected)
    assert.equal(state.sessionID, 'ses_1')
    assert.deepEqual(state.messages.map((/** @type {any} */ m) => [m.role, m.text]), [['user', 'hello'], ['assistant', 'Hi **there**']])
    assert.deepEqual(state.agents, [{ id: 'build', name: 'Build' }], 'subagents are not offered')
    assert.deepEqual(state.model, { providerID: 'p', id: 'm' })
    assert.equal(state.agent, 'build')
    assert.equal(state.changed, 1)

    // Add a file from the explorer, then send.
    await commands.get('osbOpencode.addFile')(Uri.file(path.join(workspace, 'src', 'a.ts')))
    assert.deepEqual(posted.filter((m) => m.type === 'state').at(-1).context.map((/** @type {any} */ c) => c.label), ['src/a.ts'])
    receive({ type: 'send', text: 'Explain it' })
    // A refresh replaces the latest state soon after, so look at every message posted.
    for (let i = 0; i < 330 && !posted.some((m) => m.sent === true); i++) await new Promise((r) => setTimeout(r, 30))
    assert.ok(posted.some((m) => m.sent === true), 'send acknowledged')
    assert.equal(prompts.length, 1)
    const sent = prompts[0]
    assert.equal(sent.text, '@src/a.ts\n\nExplain it')
    assert.equal(sent.files.length, 1)
    assert.equal(sent.files[0].name, 'src/a.ts')
    assert.match(sent.files[0].uri, /^file:\/\/.*\/src\/a\.ts$/)
    assert.deepEqual(sent.files[0].mention, { start: 0, end: 9, text: '@src/a.ts' })
    assert.equal(sent.delivery, undefined, 'idle sessions start a turn normally')

    // Slash commands, agents and subagents reach the webview.
    const catalog = await until((s) => s.commands.length === 2 && s.subagents.length === 1)
    assert.deepEqual(catalog.commands.map((/** @type {any} */ c) => c.name), ['goal', 'review'])
    assert.deepEqual(catalog.mentionAgents.map((/** @type {any} */ a) => [a.id, a.mode]), [['build', 'primary'], ['general', 'subagent']])
    assert.deepEqual(catalog.subagents.map((/** @type {any} */ s) => [s.id, s.agent]), [['ses_sub', 'explore']])
    assert.equal(catalog.goal, null)

    // `/goal …` runs the command (not a prompt) with its arguments.
    const promptsBefore = prompts.length
    receive({ type: 'send', text: '/goal ship the release' })
    for (let i = 0; i < 200 && !commandsRun.length; i++) await new Promise((r) => setTimeout(r, 20))
    const { delivery: _d0, ...first } = commandsRun[0]
    assert.deepEqual(first, { session: 'ses_1', name: 'goal', text: 'ship the release' })
    assert.equal(prompts.length, promptsBefore, 'a command is not sent as a prompt')
    // The goal plugin publishes the change; the header shows it.
    goal.value = { id: 'g1', objective: 'ship the release', status: 'active', rounds: 1, maxRounds: 50, boot: 'b', updatedAt: 1 }
    emitRef({ type: 'rpc.opencode.goal.changed', data: { sessionID: 'ses_1', goal: goal.value } })
    const withGoal = await until((s) => s.goal?.objective === 'ship the release')
    assert.equal(withGoal.goal.status, 'active')
    // Pause from the goal bar is `/goal pause`.
    receive({ type: 'goal', action: 'pause' })
    for (let i = 0; i < 200 && commandsRun.length < 2; i++) await new Promise((r) => setTimeout(r, 20))
    const { delivery: _d1, ...second } = commandsRun[1]
    assert.deepEqual(second, { session: 'ses_1', name: 'goal', text: 'pause' })
    receive({ type: 'goal', action: 'rm -rf' })
    // An unknown /word is plain text, sent as a prompt.
    receive({ type: 'send', text: '/etc/hosts has a typo' })
    for (let i = 0; i < 200 && prompts.length === promptsBefore; i++) await new Promise((r) => setTimeout(r, 20))
    assert.equal(prompts.at(-1).text.endsWith('/etc/hosts has a typo'), true)
    assert.equal(commandsRun.length, 2)
    // @general becomes an agent attachment pointing at the mention.
    receive({ type: 'send', text: 'ask @general to look' })
    for (let i = 0; i < 200 && !prompts.at(-1).agents; i++) await new Promise((r) => setTimeout(r, 20))
    const withAgent = prompts.at(-1)
    const at = withAgent.text.indexOf('@general')
    assert.deepEqual(withAgent.agents, [{ name: 'general', mention: { start: at, end: at + 8, text: '@general' } }])

    // Opening a subagent shows its transcript; Back returns to the chat.
    receive({ type: 'subagent', sessionID: 'ses_sub' })
    const inSub = await until((s) => s.sessionID === 'ses_sub' && s.messages.length === 1)
    assert.equal(inSub.messages[0].text, 'Found 3 files')
    assert.deepEqual(inSub.trail.map((/** @type {any} */ t) => t.id), ['ses_1'])
    assert.match(inSub.title, /Explore the repo/)
    // A sessions refresh keeps the subagent open (it is not a top-level chat).
    emitRef({ type: 'session.renamed', data: { sessionID: 'ses_1' } })
    await new Promise((r) => setTimeout(r, 400))
    assert.equal(posted.filter((m) => m.type === 'state').at(-1).sessionID, 'ses_sub')
    receive({ type: 'back' })
    const backAgain = await until((s) => s.sessionID === 'ses_1' && s.trail.length === 0)
    assert.equal(backAgain.goal?.objective, 'ship the release')
    receive({ type: 'subagent', sessionID: '../../etc' })

    // An empty send answers with a toast so the webview unlocks.
    receive({ type: 'send', text: '   ' })
    await new Promise((r) => setTimeout(r, 50))
    assert.ok(posted.some((m) => m.toast === 'Type a message first.'))
    // Unknown or malformed messages are ignored.
    receive(null)
    receive({ type: 'openFile', path: '../../etc/passwd' })
    receive({ type: 'model', providerID: 'x', id: 'nope' })

    // The plugin view lists plugins and routes RPCs to the plugin's own server, never osbplugin.
    /** @type {any[]} */
    const pluginPosts = []
    /** @type {(message: any) => void} */
    let pluginReceive = () => {}
    const pluginView = {
      webview: { ...webview, postMessage: async (/** @type {any} */ m) => void pluginPosts.push(m), onDidReceiveMessage: (/** @type {any} */ fn) => ((pluginReceive = fn), { dispose() {} }) },
      onDidDispose: () => ({ dispose() {} }),
    }
    providers.get('osbOpencode.plugins').resolveWebviewView(pluginView)
    const reply = async (/** @type {number} */ id) => {
      for (let i = 0; i < 200; i++) {
        const found = pluginPosts.find((m) => m.type === 'reply' && m.id === id)
        if (found) return found
        await new Promise((r) => setTimeout(r, 20))
      }
      throw new Error(`no reply ${id}`)
    }
    pluginReceive({ type: 'list', id: 1 })
    assert.deepEqual((await reply(1)).value.map((/** @type {any} */ p) => p.id), ['wakacode'])
    pluginReceive({ type: 'rpc', id: 2, rpcID: 'wakacode', method: 'status', input: { a: 1 }, directory: '/srv/other' })
    assert.deepEqual((await reply(2)).value, { ok: 1, directory: '/srv/other', input: { a: 1 } })
    pluginReceive({ type: 'rpc', id: 3, rpcID: 'osbplugin', method: 'authorize' })
    assert.equal((await reply(3)).ok, false)
    assert.ok(!requests.some((r) => r.includes('/api/rpc/osbplugin')))

    // Without auto-approve a permission request waits for the user.
    pendingRef.push('per_1')
    emitRef({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_1' } })
    await until((s) => s.permissions.some((/** @type {any} */ p) => p.id === 'per_1'))
    assert.equal(repliesRef.length, 0, 'nothing answered without auto-approve')
    // Turning it on answers what is waiting, once, and says so.
    receive({ type: 'autoApprove', on: true })
    for (let i = 0; i < 200 && !repliesRef.length; i++) await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(repliesRef, [{ id: 'per_1', decision: 'once' }])
    assert.ok(posted.some((m) => /Auto-approve is on/.test(m.toast || '')))
    assert.ok(patches.some((p) => p.metadata?.osbAutoApprove === true), 'marked on the server')
    await until((s) => s.autoApprove === true && s.permissions.length === 0)
    // New requests are answered as they come, also for other sessions' events of the open one.
    pendingRef.push('per_2')
    emitRef({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_2' } })
    for (let i = 0; i < 200 && repliesRef.length < 2; i++) await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(repliesRef.at(-1), { id: 'per_2', decision: 'once' })
    receive({ type: 'autoApprove', on: false })
    await until((s) => s.autoApprove === false)
    for (let i = 0; i < 200 && !patches.some((p) => p.metadata && !('osbAutoApprove' in p.metadata)); i++) await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(patches.filter((p) => p.metadata).at(-1), { metadata: {} }, 'mark cleared on the server')

    // "New chat" makes a draft: no session until the first message, which then goes to it.
    const before = createdRef.length
    receive({ type: 'new' })
    await until((s) => s.draft === true && !s.sessionID && s.messages.length === 0)
    receive({ type: 'new' })
    receive({ type: 'new' })
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(createdRef.length, before, 'pressing New chat creates nothing')
    receive({ type: 'send', text: 'first message' })
    for (let i = 0; i < 200 && !prompts.some((p) => p.session === 'ses_new'); i++) await new Promise((r) => setTimeout(r, 20))
    assert.equal(createdRef.length, before + 1, 'one session, created on send')
    assert.equal(prompts.at(-1).session, 'ses_new')
    assert.equal(prompts.at(-1).text, 'first message')
    await until((s) => s.sessionID === 'ses_new' && s.draft === false)
    // Back to the first chat for the steps below.
    receive({ type: 'select', sessionID: 'ses_1' })
    await until((s) => s.sessionID === 'ses_1')

    // Context use and model variants reach the composer.
    const rich = await until((s) => !!s.usage && s.models[0]?.variants?.length === 2)
    assert.deepEqual(rich.usage, { used: 1500, limit: 2000, measured: true })
    receive({ type: 'model', providerID: 'p', id: 'm', variant: 'high' })
    for (let i = 0; i < 200 && !models.length; i++) await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(models.at(-1), { providerID: 'p', id: 'm', variant: 'high' })
    await until((s) => s.model?.variant === 'high')
    receive({ type: 'model', providerID: 'p', id: 'm', variant: 'bogus' })
    for (let i = 0; i < 200 && models.length < 2; i++) await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(models.at(-1), { providerID: 'p', id: 'm' }, 'unknown variants fall back to the default')
    // Compact.
    receive({ type: 'compact' })
    for (let i = 0; i < 200 && !compacted.length; i++) await new Promise((r) => setTimeout(r, 20))
    assert.equal(compacted.length, 1)
    // Undo from a user message: the prompt comes back, the bar shows; Redo clears it.
    receive({ type: 'revert', messageID: 'msg_2' })
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(revert.value, null, 'only user messages can be undone')
    receive({ type: 'revert', messageID: 'msg_1' })
    await until((s) => s.revert === 'msg_1')
    assert.ok(posted.some((m) => m.restore === 'hello'), 'the undone prompt is put back')
    receive({ type: 'redo' })
    await until((s) => !s.revert)
    assert.equal(revert.value, null)
    // A pasted image goes along with the next message as a data: URL; other files are refused.
    const png = 'data:image/png;base64,' + Buffer.from('fakepng').toString('base64')
    receive({ type: 'attach', name: 'shot<1>.png', uri: png })
    const attached = await until((s) => s.attachments?.length === 1)
    assert.equal(attached.attachments[0].name, 'shot1.png')
    receive({ type: 'attach', name: 'x.svg', uri: 'data:image/svg+xml;base64,PHN2Zz4=' })
    await new Promise((r) => setTimeout(r, 50))
    assert.ok(posted.some((m) => /Only PNG/.test(m.toast || '')))
    const sentBefore = prompts.length
    receive({ type: 'send', text: 'what is in this picture' })
    for (let i = 0; i < 200 && prompts.length === sentBefore; i++) await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(prompts.at(-1).files.filter((/** @type {any} */ f) => f.uri.startsWith('data:')), [{ uri: png, name: 'shot1.png' }])
    await until((s) => s.attachments.length === 0)
    // Fork opens the copy.
    receive({ type: 'fork', messageID: 'msg_2' })
    await until((s) => s.sessionID === 'ses_new')
    assert.deepEqual(forks, [{ before: 'msg_2' }])
    receive({ type: 'select', sessionID: 'ses_1' })
    await until((s) => s.sessionID === 'ses_1')

    // Waiting messages are listed; Steer now / Cancel change them.
    const waiting = await until((s) => s.inbox?.length === 1)
    assert.deepEqual(waiting.inbox, [{ id: 'msg_q', text: 'after that, run the tests', delivery: 'queue' }])
    receive({ type: 'inbox', inboxID: 'msg_q', action: 'steer' })
    await until((s) => s.inbox?.[0]?.delivery === 'steer')
    receive({ type: 'inbox', inboxID: 'msg_q', action: 'drop table' })
    receive({ type: 'inbox', inboxID: 'msg_q', action: 'cancel' })
    await until((s) => s.inbox?.length === 0)
    assert.deepEqual(inboxCalls.map((c) => [c.method, c.id, c.delivery]), [['PATCH', 'msg_q', 'steer'], ['DELETE', 'msg_q', undefined]])
    // "Changes in this chat" lists the session's own diff; "All changes" opens the patch.
    /** @type {any[]} */
    const docs = []
    const anyWin = /** @type {any} */ (stub)
    anyWin.window.showQuickPick = async (/** @type {any[]} */ items) => (docs.push(items.map((i) => i.label)), items[0])
    anyWin.workspace.openTextDocument = async (/** @type {any} */ doc) => (docs.push(doc.content), doc)
    anyWin.window.showTextDocument = async () => undefined
    receive({ type: 'sessionChanges' })
    for (let i = 0; i < 200 && docs.length < 2; i++) await new Promise((r) => setTimeout(r, 20))
    assert.match(docs[0].join('|'), /All changes\|.*src\/a\.ts/)
    assert.match(docs[1], /\+new/)

    // Per-chat permission rules: add `edit src/** allow`, then remove the old deny, then close.
    const picks = ['add', '0', undefined]
    /** @type {string[][]} */
    const shownRules = []
    anyWin.window.showQuickPick = async (/** @type {any[]} */ items, /** @type {any} */ options) => {
      if (options?.title === 'Permissions for this chat') {
        shownRules.push(items.map((i) => i.label))
        const want = picks.shift()
        return want === undefined ? undefined : items.find((i) => i.value === (want === '0' ? String(items.filter((x) => /^\d+$/.test(x.value)).findIndex((x) => /bash/.test(x.label))) : want))
      }
      return items.find((i) => i.label === 'allow')
    }
    const inputs = ['edit', 'src/**']
    anyWin.window.showInputBox = async () => inputs.shift()
    const patchesBefore = patches.length
    receive({ type: 'sessionPermissions' })
    for (let i = 0; i < 300 && shownRules.length < 3; i++) await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(patches.slice(patchesBefore), [
      { permissions: [{ action: 'bash', resource: 'rm *', effect: 'deny' }, { action: 'edit', resource: 'src/**', effect: 'allow' }] },
      { permissions: [{ action: 'edit', resource: 'src/**', effect: 'allow' }] },
    ])
    assert.match(shownRules[0].join('|'), /DENY {2}bash {2}rm \*/)

    // `!command` runs in the session's shell, not as a prompt.
    const promptsBeforeShell = prompts.length
    receive({ type: 'send', text: '!ls -la' })
    for (let i = 0; i < 200 && !shells.length; i++) await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(shells, [{ command: 'ls -la' }])
    assert.equal(prompts.length, promptsBeforeShell)
    assert.ok(requests.some((r) => /GET \/api\/session\?.*archived=false/.test(r)), 'archived chats are not listed')
    // Archive hides the chat.
    const patchesBeforeArchive = patches.length
    receive({ type: 'archive' })
    for (let i = 0; i < 200 && patches.length === patchesBeforeArchive; i++) await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(patches.slice(patchesBeforeArchive), [{ archived: true }])
    await new Promise((r) => setTimeout(r, 300))
    receive({ type: 'select', sessionID: 'ses_1' })
    await until((s) => s.sessionID === 'ses_1')

    // Delete asks first; confirming removes the session.
    stub.window.showWarningMessage = /** @type {any} */ (async () => 'Delete')
    await commands.get('osbOpencode.deleteSession')()
    assert.ok(requests.includes('DELETE /api/session/ses_1'))

    // Check Config opens a report with secrets hidden.
    /** @type {string[]} */
    const opened = []
    const anyStub = /** @type {any} */ (stub)
    anyStub.workspace.openTextDocument = async (/** @type {any} */ doc) => (opened.push(doc.content), doc)
    anyStub.window.showTextDocument = async () => undefined
    await commands.get('osbOpencode.checkConfig')()
    assert.equal(opened.length, 1)
    assert.match(opened[0], /1 config file, 1 plugin, 0 MCP servers/)
    assert.match(opened[0], /wakacode.*active \(GUI\)/)
    assert.doesNotMatch(opened[0], /sk-secret/)
  } finally {
    for (const d of subscriptions) d.dispose?.()
    server.closeAllConnections()
    server.close()
    delete process.env.OSB_VSCODE_CONFIG
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
