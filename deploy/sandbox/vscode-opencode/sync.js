// @ts-check
// Keeps VS Code settings, keybindings, snippets, extensions and themes (a theme is an
// extension plus `workbench.colorTheme`/`iconTheme`) the same in every sandbox through the
// manager's shared profile (docs/vscode.md in osbmanager). Each sandbox can be switched off.
'use strict'

const vscode = require('vscode')
const os = require('node:os')
const path = require('node:path')
const { parseJsonc, syncableSettings, contentKey, snippetFileOk, syncDecision, extensionChanges } = require('./lib')

const POLL_MS = 30_000
const PUSH_DELAY_MS = 2_000
const SELF = 'osb.osb-opencode'
const STATE = 'osbSync.v1'
const MAX_SNIPPET_BYTES = 128 * 1024

/** @typedef {{ settings: Record<string, unknown>, keybindings: unknown[], snippets: Record<string, string>, extensions: string[] }} Content */

/** A settings or keybindings file with JSON errors: sync waits until it is fixed. */
class InvalidFile extends Error {
  /** @param {vscode.Uri} uri */
  constructor(uri) {
    super(`${path.basename(uri.path)} has errors; settings sync waits until it is fixed`)
  }
}

class SettingsSync {
  /**
   * @param {vscode.ExtensionContext} context
   * @param {{ url: string, token: string }} manager
   */
  constructor(context, manager) {
    this.context = context
    this.manager = { url: manager.url.replace(/\/+$/, ''), token: manager.token }
    this.log = vscode.window.createOutputChannel('OSB Sync')
    /**
     * What was last applied or pushed here. In VS Code Server both the user settings and
     * `globalState` live in the browser (IndexedDB), so they stay consistent per browser.
     * @type {{ revision: number, key: string, extensions: string[] }}
     */
    this.last = context.globalState.get(STATE) ?? { revision: 0, key: '', extensions: [] }
    this.applying = false
    this.running = false
    this.disabled = false
    /** Sync is switched off for this sandbox in the manager (423); polling continues. */
    this.paused = false
    this.lastError = ''
    /** @type {NodeJS.Timeout | undefined} */
    this.pushTimer = undefined
    /** @type {{ settings: vscode.Uri, keybindings: vscode.Uri | null, snippets: vscode.Uri, where: string } | undefined} */
    this.files = undefined
    /** @type {vscode.EventEmitter<void>} */
    this.changed = new vscode.EventEmitter()
  }

  /** One line for the status bar and the chat panel. */
  status() {
    if (this.disabled) return 'Settings sync unavailable'
    if (this.paused) return 'Settings sync off for this sandbox'
    if (this.lastError) return `Settings sync: ${this.lastError}`
    return this.last.revision ? `Settings synced (revision ${this.last.revision})` : 'Settings sync waiting'
  }

  /** @param {string} message */
  note(message) {
    this.log.appendLine(`[${new Date().toISOString()}] ${message}`)
  }

  start() {
    const timer = setInterval(() => void this.tick(), POLL_MS)
    this.context.subscriptions.push(
      { dispose: () => clearInterval(timer) },
      { dispose: () => clearTimeout(this.pushTimer) },
      this.log,
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (!event.affectsConfiguration('osbOpencode')) this.schedule()
      }),
      vscode.extensions.onDidChange(() => this.schedule()),
    )
    void this.tick()
  }

  schedule() {
    if (this.applying || this.disabled || this.paused) return
    clearTimeout(this.pushTimer)
    this.pushTimer = setTimeout(() => void this.tick(), PUSH_DELAY_MS)
  }

  /**
   * Where user settings live. In VS Code Server they are in the browser (IndexedDB) behind
   * the workbench's `vscode-userdata:` file system, which this remote extension reaches
   * through `vscode.workspace.fs`; writes there apply in the page at once. A missing file is
   * fine (nothing customised yet). Only when that file system is absent do we fall back to the
   * server's `User` folder.
   */
  async locate() {
    if (this.files) return this.files
    const settings = vscode.Uri.from({ scheme: 'vscode-userdata', path: '/User/settings.json' })
    let browser = true
    try {
      await vscode.workspace.fs.stat(settings)
    } catch (error) {
      const code = /** @type {any} */ (error)?.code
      browser = code === 'FileNotFound' || code === 'EntryNotFound' || /FileNotFound|EntryNotFound|ENOENT/.test(String(error))
      if (!browser) this.note(`Browser settings unavailable (${error instanceof Error ? error.message : error})`)
    }
    if (browser) {
      this.files = {
        settings,
        keybindings: vscode.Uri.from({ scheme: 'vscode-userdata', path: '/User/keybindings.json' }),
        snippets: vscode.Uri.from({ scheme: 'vscode-userdata', path: '/User/snippets' }),
        where: 'browser user settings',
      }
    } else {
      const user = path.join(os.homedir(), '.vscode-server', 'data', 'User')
      await vscode.workspace.fs.createDirectory(vscode.Uri.file(user))
      this.files = {
        settings: vscode.Uri.file(path.join(user, 'settings.json')),
        keybindings: vscode.Uri.file(path.join(user, 'keybindings.json')),
        snippets: vscode.Uri.file(path.join(user, 'snippets')),
        where: `server user settings in ${user}`,
      }
    }
    this.note(`Syncing ${this.files.where} (last revision ${this.last.revision})`)
    return this.files
  }

  /**
   * A JSONC file's value: `empty` when the file is missing or blank. A file that does not
   * parse throws, so a half-typed settings.json is never shared as "no settings".
   * @param {vscode.Uri} uri @param {any} empty
   */
  async readJson(uri, empty) {
    let text
    try {
      text = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8')
    } catch {
      return empty
    }
    if (!text.trim()) return empty
    const INVALID = Symbol('invalid')
    const value = parseJsonc(text, INVALID)
    if (value === INVALID) throw new InvalidFile(uri)
    return value
  }

  /** Extensions the user installed (not built in, not this one). */
  installed() {
    return vscode.extensions.all
      .filter((e) => {
        if (e.id.toLowerCase() === SELF || e.packageJSON?.isBuiltin) return false
        const where = (e.extensionUri?.path || e.extensionPath || '').replace(/\\/g, '/')
        return !where.startsWith('/opt/vscode-server/') && !where.startsWith('/opt/openvscode-server/')
      })
      .map((e) => e.id)
      .sort()
  }

  /**
   * User snippet files as text (kept verbatim, comments included). Files the manager would
   * refuse, and anything past the size limit, are left out.
   * @param {vscode.Uri} dir
   * @returns {Promise<Record<string, string>>}
   */
  async readSnippets(dir) {
    /** @type {[string, vscode.FileType][]} */
    let entries = []
    try {
      entries = await vscode.workspace.fs.readDirectory(dir)
    } catch {
      return {}
    }
    /** @type {Record<string, string>} */
    const out = {}
    let total = 0
    for (const [name, type] of entries.sort(([a], [b]) => a.localeCompare(b))) {
      if (type !== vscode.FileType.File || !snippetFileOk(name)) continue
      const text = Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(dir, name))).toString('utf8')
      total += name.length + text.length
      if (total > MAX_SNIPPET_BYTES || Object.keys(out).length >= 100) break
      out[name] = text
    }
    return out
  }

  /** @returns {Promise<Content>} */
  async local() {
    const files = await this.locate()
    const settings = await this.readJson(files.settings, {})
    const keybindings = files.keybindings ? await this.readJson(files.keybindings, []) : []
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new InvalidFile(files.settings)
    if (!Array.isArray(keybindings)) throw new InvalidFile(/** @type {vscode.Uri} */ (files.keybindings))
    const snippets = await this.readSnippets(files.snippets)
    return { settings: syncableSettings(settings), keybindings, snippets, extensions: this.installed() }
  }

  /**
   * Makes the snippets folder match `wanted`: writes changed files and removes synced ones
   * that are gone from the profile.
   * @param {vscode.Uri} dir @param {Record<string, string>} wanted
   */
  async writeSnippets(dir, wanted) {
    const current = await this.readSnippets(dir)
    if (Object.keys(wanted).length) await vscode.workspace.fs.createDirectory(dir)
    for (const [name, text] of Object.entries(wanted)) {
      if (!snippetFileOk(name) || current[name] === text) continue
      await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(dir, name), Buffer.from(text))
    }
    for (const name of Object.keys(current)) {
      if (!(name in wanted)) await vscode.workspace.fs.delete(vscode.Uri.joinPath(dir, name)).then(undefined, () => {})
    }
  }

  /**
   * @param {string} method
   * @param {unknown} [body]
   */
  async call(method, body) {
    const res = await fetch(`${this.manager.url}/api/client/vscode/profile`, {
      method,
      headers: {
        authorization: `Bearer ${this.manager.token}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    })
    const text = await res.text()
    return { status: res.status, data: text ? JSON.parse(text) : null }
  }

  /** @param {{ revision: number, key: string, extensions?: string[] }} last */
  async remember(last) {
    this.last = { revision: last.revision, key: last.key, extensions: last.extensions ?? this.last.extensions }
    await this.context.globalState.update(STATE, this.last)
  }

  /** @param {Content} local */
  async backup(local) {
    const file = path.join(os.homedir(), '.vscode-server', `osb-sync-backup-${Date.now()}.json`)
    await vscode.workspace.fs.writeFile(vscode.Uri.file(file), Buffer.from(JSON.stringify(local, null, 2) + '\n'))
    this.note(`Saved local settings to ${file} before taking the shared profile`)
  }

  /** @param {any} profile */
  async apply(profile) {
    const files = await this.locate()
    this.applying = true
    try {
      // Keep this extension's own keys in the file; they are never shared. (The file is valid
      // here: every round reads it through local() first.)
      const current = await this.readJson(files.settings, {}).catch(() => ({}))
      const own = Object.fromEntries(Object.entries(current || {}).filter(([k]) => k.startsWith('osbOpencode.')))
      const settings = { ...syncableSettings(profile.settings), ...own }
      await vscode.workspace.fs.writeFile(files.settings, Buffer.from(JSON.stringify(settings, null, 2) + '\n'))
      if (files.keybindings)
        await vscode.workspace.fs.writeFile(
          files.keybindings,
          Buffer.from(JSON.stringify(profile.keybindings ?? [], null, 2) + '\n'),
        )
      // Older managers send no snippets: leave the folder alone.
      if (profile.snippets && typeof profile.snippets === 'object') await this.writeSnippets(files.snippets, profile.snippets)
      const changes = extensionChanges(this.installed(), profile.extensions ?? [], this.last.extensions ?? [])
      for (const id of changes.install) {
        try {
          await vscode.commands.executeCommand('workbench.extensions.installExtension', id)
          this.note(`Installed ${id}`)
        } catch (error) {
          this.note(`Could not install ${id}: ${error instanceof Error ? error.message : error}`)
        }
      }
      for (const id of changes.uninstall) {
        try {
          await vscode.commands.executeCommand('workbench.extensions.uninstallExtension', id)
          this.note(`Uninstalled ${id}`)
        } catch (error) {
          this.note(`Could not uninstall ${id}: ${error instanceof Error ? error.message : error}`)
        }
      }
      // Let configuration and extension events from the write settle before listening again.
      await new Promise((resolve) => setTimeout(resolve, 1500))
    } finally {
      this.applying = false
    }
    const after = await this.local()
    await this.remember({ revision: profile.revision, key: contentKey(after), extensions: profile.extensions ?? [] })
    this.note(`Applied shared profile revision ${profile.revision}`)
  }

  /** @param {Content} local @param {number} base */
  async push(local, base) {
    const { status, data } = await this.call('PUT', { base_revision: base, ...local })
    if (status === 409) return false
    if (status !== 200) throw new Error(data?.error || `Manager answered ${status}`)
    await this.remember({ revision: data.revision, key: contentKey(local), extensions: local.extensions })
    this.note(`Shared local changes as revision ${data.revision}`)
    return true
  }

  /** One sync round: pull, decide, then push or apply. Never overlaps itself. */
  async tick() {
    if (this.running || this.applying || this.disabled) return
    this.running = true
    try {
      const got = await this.call('GET')
      if (got.status === 403 || got.status === 404) {
        this.disabled = true
        this.note(`Settings sync is not available here (manager answered ${got.status}).`)
        return
      }
      if (got.status === 423) {
        if (!this.paused) this.note('Settings sync is off for this sandbox; local settings stay as they are.')
        this.paused = true
        return
      }
      if (got.status !== 200) throw new Error(`Manager answered ${got.status}`)
      if (this.paused) {
        this.note('Settings sync is on again for this sandbox.')
        this.paused = false
        // Back on: the shared profile wins over what changed here meanwhile (kept as a backup).
        await this.remember({ revision: 0, key: '' })
      }
      const server = got.data
      if (!server.snippets) server.snippets = {}
      const local = await this.local() // also loads the saved state on the first round
      const decision = syncDecision(local, server, this.last)
      if (decision.action === 'none') {
        if (decision.adopt !== undefined && decision.adopt !== this.last.revision)
          await this.remember({ revision: server.revision, key: contentKey(local), extensions: server.extensions })
      } else if (decision.action === 'push') {
        if (!(await this.push(local, server.revision))) {
          // Someone saved in between: take theirs, keep ours as a backup.
          const fresh = (await this.call('GET')).data
          await this.backup(local)
          await this.apply(fresh)
        }
      } else {
        if (decision.action === 'conflict') await this.backup(local)
        await this.apply(server)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // Say it once per problem, not every 30 s.
      if (message !== this.lastError) this.note(error instanceof InvalidFile ? message : `Sync failed: ${message}`)
      this.lastError = message
      return
    } finally {
      this.running = false
      this.changed.fire()
    }
    this.lastError = ''
    this.changed.fire()
  }
}

module.exports = { SettingsSync }
