import { useEffect, useState } from 'react'
import { parse, modify, applyEdits, type ParseError } from 'jsonc-parser'
import { Block, Btn, ConfirmButton, Notice, Empty } from '../ui'
import type { McpState, Rule } from '../types'
import { computers, describe, noAccess, RuleEditor, withRule } from './Access'
import { fileBlob, replaceFile, upload, type Controls } from './SettingsPage'

const MCP_STATES: { value: McpState; label: string }[] = [
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off (listed)' },
  { value: 'hidden', label: 'Hidden' },
]
const mcpLabel = (s: McpState) => MCP_STATES.find((o) => o.value === s)!.label

type Plugin = string | { package: string; options?: Record<string, unknown> }
type Server = {
  type: 'local' | 'remote'
  url?: string
  command?: string[]
  oauth?: false | Record<string, unknown>
  disabled?: boolean
  [k: string]: unknown
}
type Config = { plugins?: Plugin[]; mcp?: { servers?: Record<string, Server> } }
const nameOf = (p: Plugin) => (typeof p === 'string' ? p : p.package)
const bridge = (name: string) => /(?:^|[\\/:])osbplugin(?:[@#\\/]|$)/i.test(name)
const stringify = (v: unknown) => JSON.stringify(v, null, 2)
function object(text: string) {
  const errors: ParseError[] = []
  const v = parse(text, errors, { allowTrailingComma: true })
  if (errors.length || !v || typeof v !== 'object' || Array.isArray(v))
    throw Error('Expected a JSON object. Check syntax before saving.')
  return v
}

export function ConfigEditor({
  mcp,
  state,
  clients,
  api,
  run,
  commit,
}: Controls & { mcp: boolean }) {
  const paths = ['opencode.jsonc', 'opencode.json']
  const [path, setPath] = useState(
    paths.find((p) => state.files.some((f) => f.path === p)) || paths[0],
  )
  const file = state.files.find((f) => f.path === path)
  const [source, setSource] = useState<{ content: string; config: Config }>()
  const [issue, setIssue] = useState('')
  const [position, setPosition] = useState<number | null>(null)
  const [name, setName] = useState(''),
    [text, setText] = useState('{}')
  const [editing, setEditing] = useState('')
  const [type, setType] = useState<'local' | 'remote'>('remote')
  const [target, setTarget] = useState(''),
    [oauth, setOauth] = useState('automatic'),
    [disabled, setDisabled] = useState(false)
  const [status, setStatus] = useState<string[]>([])
  const [ruleFor, setRuleFor] = useState('')
  const [localName, setLocalName] = useState('')
  const access = state.access ?? noAccess
  const names = computers(clients)
  async function saveRule(name: string, rule: Rule<McpState> | undefined) {
    await commit(rule ? `Set MCP access for ${name}` : `Use the config for MCP server ${name}`, {
      access: withRule(access, 'mcp', name, rule),
    })
  }
  useEffect(() => {
    let live = true
    async function load() {
      const content = file
        ? await (await fileBlob(api, file.sha256)).text()
        : '{\n  "$schema": "https://opencode.ai/config.json"\n}\n'
      const config: Config = object(content)
      if (
        config.plugins !== undefined &&
        (!Array.isArray(config.plugins) ||
          config.plugins.some((p) => !p || typeof nameOf(p) !== 'string'))
      )
        throw Error('Edit the plugins array in Files before continuing.')
      if (
        config.mcp?.servers &&
        Object.values(config.mcp.servers).some((s) => !s || !['local', 'remote'].includes(s.type))
      )
        throw Error('Edit mcp.servers in Files before continuing.')
      if (live) setSource({ content, config })
    }
    setSource(undefined)
    setIssue('')
    load().catch((e) => {
      if (live) setIssue(e.message)
    })
    return () => {
      live = false
    }
  }, [file, api, path])
  const plugins = source?.config.plugins ?? []
  const servers = source?.config.mcp?.servers ?? {}
  async function save(message: string, at: (string | number)[], next: unknown) {
    if (!source) throw Error('Configuration not loaded')
    const content = applyEdits(
      source.content,
      modify(source.content, at, next, {
        formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' },
      }),
    )
    object(content)
    const updated = await upload(api, path, new Blob([content]))
    const profile = state.profile.defaults.includes('config')
      ? state.profile
      : { ...state.profile, defaults: [...state.profile.defaults, 'config'] }
    await commit(message, { files: replaceFile(state.files, updated), profile })
  }
  async function savePlugin() {
    const spec = name.trim()
    if (!spec || bridge(spec) || plugins.some((p, i) => i !== position && nameOf(p) === spec))
      throw Error('Enter a unique non-bridge package.')
    const options = object(text)
    const original = position === null ? null : plugins[position]
    const plugin =
      Object.keys(options).length || (typeof original === 'object' && original)
        ? { ...(typeof original === 'object' ? original : {}), package: spec, options }
        : spec
    await save(
      `${position === null ? 'Add' : 'Update'} plugin ${spec}`,
      ['plugins', position ?? -1],
      plugin,
    )
  }
  function editServer(key: string, server: Server) {
    const { type, url, command, disabled, oauth, ...other } = server
    setEditing(key)
    setName(key)
    setType(type)
    setDisabled(!!disabled)
    setTarget(type === 'remote' ? (url ?? '') : JSON.stringify(command ?? []))
    setOauth(oauth === false ? 'off' : oauth ? 'custom' : 'automatic')
    setText(stringify(oauth ? { ...other, oauth } : other))
  }
  async function saveServer() {
    const key = name.trim()
    if (
      !/^[a-zA-Z0-9_-]{1,128}$/.test(key) ||
      ['__proto__', 'constructor', 'prototype'].includes(key) ||
      (!editing && Object.hasOwn(servers, key))
    )
      throw Error('Use a unique server name with letters, digits, _ or -.')
    const extra = object(text)
    const server: Server = { ...extra, type, disabled }
    if (type === 'remote') {
      const url = new URL(target)
      if (!['http:', 'https:'].includes(url.protocol) || url.password || url.username)
        throw Error('Use an HTTP(S) URL without credentials.')
      server.url = target.trim()
      delete server.command
      if (oauth === 'off') server.oauth = false
      else if (oauth === 'automatic') delete server.oauth
      else if (!extra.oauth || typeof extra.oauth !== 'object' || Array.isArray(extra.oauth))
        throw Error('Add an oauth object to the options, or use Automatic.')
    } else {
      delete server.url
      delete server.oauth
      const argv = JSON.parse(target)
      if (!Array.isArray(argv) || !argv.length || argv.some((s) => typeof s !== 'string'))
        throw Error('Use a JSON array of command arguments.')
      server.command = argv
    }
    await save(`${editing ? 'Update' : 'Add'} MCP server ${key}`, ['mcp', 'servers', key], server)
  }
  async function inspect() {
    const rows = await Promise.all(
      clients
        .filter((c) => c.online)
        .map(async (c) => {
          try {
            const { result } = await api<{
              result: { mcp: { name: string; status: string }[] } | { id: string; status: string }[]
            }>(`/api/clients/${c.id}/rpc`, 'POST', {
              method: mcp ? 'catalog.get' : 'plugins.list',
              params: {},
            })
            const info = Array.isArray(result)
              ? result.map((p) => `${p.id}: ${p.status}`)
              : result.mcp.map((s) => `${s.name}: ${s.status}`)
            return `${c.name}: ${info.join(' · ') || 'None loaded'}`
          } catch {
            return `${c.name}: Unable to fetch status`
          }
        }),
    )
    setStatus(rows.length ? rows : ['No machines online.'])
  }
  return (
    <>
      <div className="row">
        <select
          aria-label="Global config file"
          value={path}
          onChange={(e) => {
            setPath(e.target.value)
            setPosition(null)
            editServer('', { type: 'remote' })
          }}
        >
          {paths.map((p) => (
            <option key={p}>{p}</option>
          ))}
        </select>
        <Btn onClick={() => run(inspect)}>Check machines</Btn>
      </div>
      {status.map((s, i) => (
        <small key={i}>{s}</small>
      ))}
      {issue && <Notice tone="error">{issue}</Notice>}
      {source &&
        (mcp ? (
          <>
            <Block
              title="MCP servers"
              hint="For OAuth, sign in once using /mcps, then import the account under Logins. Keep the same server name and URL."
            >
              {!Object.keys(servers).length && <Empty>No MCP servers in this file.</Empty>}
              {Object.entries(servers).map(([key, s]) => (
                <div className="entry" key={key}>
                  <div className="row">
                    <span>
                      <strong>{key}</strong> · {s.type}
                      {s.disabled ? ' · Disabled in config' : ''}
                      {s.type === 'remote' &&
                      state.logins.some(
                        (l) => l.integration_id.startsWith('mcp_') && l.integration_name === key,
                      )
                        ? ' · Login shared'
                        : ''}
                      <small>{s.type === 'remote' ? s.url : s.command?.[0]}</small>
                      <small>
                        Access: {describe(access.mcp[key], mcpLabel) ?? 'As configured everywhere'}
                      </small>
                    </span>
                    <Btn onClick={() => setRuleFor(ruleFor === key ? '' : key)}>Access</Btn>
                    <Btn onClick={() => editServer(key, s)}>Edit</Btn>
                    <ConfirmButton
                      label="Remove"
                      confirmLabel="Remove & push"
                      onConfirm={() =>
                        run(() =>
                          save(`Remove MCP server ${key}`, ['mcp', 'servers', key], undefined),
                        )
                      }
                    />
                  </div>
                  {ruleFor === key && (
                    <RuleEditor
                      rule={
                        access.mcp[key] ?? { default: s.disabled ? 'off' : 'on', computers: {} }
                      }
                      options={MCP_STATES}
                      names={names}
                      onSave={(rule) => run(() => saveRule(key, rule))}
                      onReset={
                        access.mcp[key] ? () => run(() => saveRule(key, undefined)) : undefined
                      }
                      resetLabel="Use the config"
                    />
                  )}
                </div>
              ))}
            </Block>
            <Block
              title="Servers configured on one computer"
              hint="Rules also apply to servers a computer has in its own config, such as a camera server you keep on one laptop. Hidden servers are not listed there, and are never started."
            >
              {Object.keys(access.mcp)
                .filter((key) => !Object.hasOwn(servers, key))
                .map((key) => (
                  <div className="entry" key={key}>
                    <div className="row">
                      <span>
                        <strong>{key}</strong>
                        <small>Access: {describe(access.mcp[key], mcpLabel)}</small>
                      </span>
                      <Btn onClick={() => setRuleFor(ruleFor === key ? '' : key)}>Access</Btn>
                      <ConfirmButton
                        label="Remove rule"
                        confirmLabel="Remove & push"
                        onConfirm={() => run(() => saveRule(key, undefined))}
                      />
                    </div>
                    {ruleFor === key && (
                      <RuleEditor
                        rule={access.mcp[key]}
                        options={MCP_STATES}
                        names={names}
                        onSave={(rule) => run(() => saveRule(key, rule))}
                      />
                    )}
                  </div>
                ))}
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  const key = localName.trim()
                  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(key)) return
                  setRuleFor(key)
                  setLocalName('')
                }}
              >
                <input
                  aria-label="Local server name"
                  placeholder="Server name, for example cammcp"
                  value={localName}
                  onChange={(e) => setLocalName(e.target.value)}
                />
                <Btn type="submit" variant="outline" disabled={!localName.trim()}>
                  Add rule
                </Btn>
              </form>
              {ruleFor &&
                !Object.hasOwn(servers, ruleFor) &&
                !Object.hasOwn(access.mcp, ruleFor) && (
                  <>
                    <strong>{ruleFor}</strong>
                    <RuleEditor
                      rule={{ default: 'hidden', computers: {} }}
                      options={MCP_STATES}
                      names={names}
                      onSave={(rule) => run(() => saveRule(ruleFor, rule))}
                      onReset={() => setRuleFor('')}
                      resetLabel="Cancel"
                    />
                  </>
                )}
            </Block>
            <Block title={editing ? `Edit ${editing}` : 'Add MCP server'}>
              <div className="row">
                <input
                  aria-label="Server name"
                  disabled={!!editing}
                  placeholder="Server name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
                <select
                  aria-label="Server type"
                  value={type}
                  onChange={(e) => {
                    setType(e.target.value as Server['type'])
                    setTarget('')
                    setText('{}')
                    setOauth('automatic')
                  }}
                >
                  <option value="remote">Remote</option>
                  <option value="local">Local</option>
                </select>
              </div>
              <input
                aria-label={type === 'remote' ? 'Server URL' : 'Command array'}
                value={target}
                placeholder={
                  type === 'remote' ? 'https://mcp.example.com/mcp' : '["npx", "-y", "example-mcp"]'
                }
                onChange={(e) => setTarget(e.target.value)}
              />
              {type === 'remote' && (
                <label>
                  OAuth
                  <select value={oauth} onChange={(e) => setOauth(e.target.value)}>
                    <option value="automatic">Automatic</option>
                    <option value="custom">Custom registration</option>
                    <option value="off">Off</option>
                  </select>
                </label>
              )}
              <label>
                <input
                  type="checkbox"
                  checked={disabled}
                  onChange={(e) => setDisabled(e.target.checked)}
                />
                Disabled
              </label>
              <small>
                Extra options (JSON):{' '}
                {type === 'remote'
                  ? 'headers, oauth (client_id, client_secret, scope, callback_port, redirect_uri, auth_server_metadata_url)'
                  : 'cwd, environment'}
                , codemode, timeout, protocol, pool. Use {'{env:NAME}'} for secrets. Inline values
                appear in file history.
              </small>
              <textarea
                rows={6}
                aria-label="MCP options"
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
              <div className="row">
                <Btn variant="primary" onClick={() => run(saveServer)}>
                  Save server & push
                </Btn>
                {editing && <Btn onClick={() => editServer('', { type: 'remote' })}>Cancel</Btn>}
              </div>
            </Block>
          </>
        ) : (
          <>
            <Block
              title="Plugins"
              hint="Only add trusted packages. They run on syncing machines. The bridge stays local."
            >
              {!plugins.length && <Empty>No packages in this file.</Empty>}
              {plugins.map((p, i) => {
                const spec = nameOf(p)
                return (
                  <div key={i} className="row">
                    <span>{spec}</span>
                    {bridge(spec) ? (
                      <small>Per machine</small>
                    ) : (
                      <>
                        {[-1, 1].map((d) => (
                          <Btn
                            key={d}
                            size="xs"
                            disabled={!plugins[i + d]}
                            onClick={() =>
                              run(async () => {
                                const list = plugins.slice()
                                ;[list[i], list[i + d]] = [list[i + d], list[i]]
                                await save(`Move plugin ${spec}`, ['plugins'], list)
                              })
                            }
                          >
                            {d === 1 ? 'Down' : 'Up'}
                          </Btn>
                        ))}
                        <Btn
                          onClick={() => {
                            setPosition(i)
                            setName(spec)
                            setText(stringify(typeof p === 'string' ? {} : (p.options ?? {})))
                          }}
                        >
                          Edit
                        </Btn>
                        <ConfirmButton
                          label="Remove"
                          confirmLabel="Remove & push"
                          onConfirm={() =>
                            run(() => save(`Remove plugin ${spec}`, ['plugins', i], undefined))
                          }
                        />
                      </>
                    )}
                  </div>
                )
              })}
            </Block>
            <Block
              title={position === null ? 'Add plugin' : 'Edit plugin'}
              hint="Enter an npm or GitHub package, then its options as JSON. Use Overview to add custom settings files."
            >
              <input
                aria-label="Plugin package"
                placeholder="oh-my-opencode-slim"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
              <textarea
                aria-label="Plugin options"
                rows={6}
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
              <div className="row">
                <Btn variant="primary" onClick={() => run(savePlugin)}>
                  Save plugin & push
                </Btn>
                {position !== null && (
                  <Btn
                    onClick={() => {
                      setName('')
                      setText('{}')
                      setPosition(null)
                    }}
                  >
                    Cancel
                  </Btn>
                )}
              </div>
            </Block>
          </>
        ))}
    </>
  )
}
