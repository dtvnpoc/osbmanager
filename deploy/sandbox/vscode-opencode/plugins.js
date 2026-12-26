// @ts-check
// "Plugins" view: runs this workspace's OpenCode GUI plugins (such as WakaCode's time display)
// with the OSB Manager plugin runtime, built into media/plugins by `npm run build:vscode` in
// osbmanager/ui. Each plugin runs in its own worker inside the webview, with no network access;
// its only way out is an RPC to its own server plugin, which this file makes on its behalf.
'use strict'

const vscode = require('vscode')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { guiBundle, pluginEntries } = require('./lib')

const RPC_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/
// The OSB plugin's own RPCs (enrollment, tunnel) are never for GUI plugins.
const BLOCKED_RPC = /^osbplugin/i

class PluginsView {
  /**
   * @param {vscode.ExtensionContext} context
   * @param {any} chat the Chat (its `api`, `config`, `sessions`, `sessionID`, `busy`, `connected`)
   */
  constructor(context, chat) {
    this.context = context
    this.chat = chat
    /** @type {vscode.WebviewView | undefined} */
    this.view = undefined
    this.status = vscode.window.createStatusBarItem('osbOpencode.plugins', vscode.StatusBarAlignment.Right, 99)
    this.status.name = 'OpenCode plugins'
    this.status.command = 'osbOpencode.plugins.focus'
    context.subscriptions.push(
      this.status,
      chat.changedState.event(() => this.postState()),
    )
  }

  get media() {
    return vscode.Uri.joinPath(this.context.extensionUri, 'media', 'plugins')
  }

  built() {
    return fs.existsSync(path.join(this.media.fsPath, 'plugins.js'))
  }

  hostState() {
    const chat = this.chat
    const workspace = chat.config.workspace
    return {
      route: { kind: chat.sessionID ? 'session' : 'home', server: 'sandbox', directory: workspace, sessionId: chat.sessionID ?? null },
      connected: !!chat.connected,
      serverName: 'This sandbox',
      sessions: chat.sessions.slice(0, 200).map((/** @type {any} */ s) => ({
        id: s.id,
        title: s.title || 'Untitled',
        directory: s.location?.directory ?? s.directory ?? workspace,
        busy: chat.busy.has(s.id),
      })),
      locale: vscode.env.language || 'en',
      reducedMotion: false,
    }
  }

  postState() {
    if (!this.view) return
    const state = this.hostState()
    const key = JSON.stringify(state)
    if (key === this.lastState) return
    this.lastState = key
    void this.view.webview.postMessage({ type: 'state', state, workspace: this.chat.config.workspace })
  }

  /** @param {any} message */
  async onMessage(message) {
    if (!message || typeof message !== 'object') return
    const reply = (/** @type {Record<string, unknown>} */ body) => void this.view?.webview.postMessage({ type: 'reply', id: message.id, ...body })
    const api = this.chat.api
    try {
      switch (message.type) {
        case 'ready':
          this.lastState = undefined
          return this.postState()
        case 'list':
          return reply({ ok: true, value: pluginEntries(await api.plugins()) })
        case 'gui': {
          const id = typeof message.pluginId === 'string' ? message.pluginId : ''
          if (!/^[A-Za-z0-9@][A-Za-z0-9@._/:-]{0,200}$/.test(id)) return reply({ ok: false, error: 'Invalid plugin id' })
          return reply({ ok: true, value: guiBundle(id, await api.pluginGui(id)) })
        }
        case 'rpc': {
          const rpcID = typeof message.rpcID === 'string' ? message.rpcID : ''
          const method = typeof message.method === 'string' && message.method.length <= 128 ? message.method : ''
          if (!RPC_ID.test(rpcID) || BLOCKED_RPC.test(rpcID) || !method) return reply({ ok: false, error: 'This RPC is not available to GUI plugins' })
          // Plugins scope RPCs to the folder they show (like OpenCode Desktop), else the workspace.
          const directory = typeof message.directory === 'string' && path.isAbsolute(message.directory) ? message.directory : undefined
          const output = await api.rpc(rpcID, method, message.input, directory)
          return reply({ ok: true, value: output?.output ?? null })
        }
        case 'status': {
          // Title bar items (`titlebar.end`) as text, mirrored in the status bar.
          const text = typeof message.text === 'string' ? message.text.replace(/\s+/g, ' ').trim().slice(0, 80) : ''
          if (text) {
            this.status.text = `$(extensions) ${text}`
            this.status.tooltip = 'OpenCode plugins. Click to open.'
            this.status.show()
          } else this.status.hide()
          return
        }
        case 'openLink': {
          const url = typeof message.url === 'string' ? message.url : ''
          if (/^https?:\/\//i.test(url)) void vscode.env.openExternal(vscode.Uri.parse(url))
          return
        }
        case 'copy':
          if (typeof message.text === 'string' && message.text.length <= 100_000) await vscode.env.clipboard.writeText(message.text)
          return
        case 'toast': {
          const text = typeof message.text === 'string' ? message.text.slice(0, 500) : ''
          if (text) void (message.tone === 'error' ? vscode.window.showErrorMessage(text) : vscode.window.showInformationMessage(text))
          return
        }
      }
    } catch (error) {
      reply({ ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  /** @param {vscode.WebviewView} view */
  resolveWebviewView(view) {
    this.view = view
    this.lastState = undefined
    view.webview.options = { enableScripts: true, localResourceRoots: [this.media] }
    view.webview.html = this.built() ? this.html(view.webview) : missingHtml()
    view.webview.onDidReceiveMessage((message) => void this.onMessage(message), null, this.context.subscriptions)
    view.onDidDispose(() => (this.view = undefined), null, this.context.subscriptions)
  }

  /** @param {vscode.Webview} webview */
  html(webview) {
    const nonce = crypto.randomBytes(16).toString('base64')
    const js = webview.asWebviewUri(vscode.Uri.joinPath(this.media, 'plugins.js'))
    const css = webview.asWebviewUri(vscode.Uri.joinPath(this.media, 'plugins.css'))
    // Plugin code is compiled and run inside blob workers ('unsafe-eval' there), never on the page.
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; script-src 'nonce-${nonce}' 'unsafe-eval' blob:; worker-src blob:;">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>OpenCode plugins</title>
</head>
<body>
<div id="root"></div>
<script nonce="${nonce}" type="module" src="${js}"></script>
</body>
</html>`
  }
}

function missingHtml() {
  return `<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';"></head>
<body style="font-family: var(--vscode-font-family); color: var(--vscode-descriptionForeground); padding: 8px 12px">
The plugin view is not part of this build. Update the sandbox to get it.</body></html>`
}

module.exports = { PluginsView }
