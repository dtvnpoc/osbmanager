import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  LuCheck,
  LuChevronDown,
  LuCopy,
  LuExternalLink,
  LuPlus,
  LuRefreshCw,
  LuSend,
} from 'react-icons/lu'
import { SiDiscord } from 'react-icons/si'
import type { Client, SyncApi } from './types'
import { Block, Btn, Check, ConfirmButton, Empty, ICON_SMALL, Notice, Spinner, Tag } from './ui'
import { Select, type SelectOption } from './Select'
import './discord.css'

type Rule = {
  id: string
  name: string
  events: string[]
  clients: string[]
  channel_id: string
  mention: string
  subagents: boolean
  enabled: boolean
}

type DiscordConfig = {
  enabled: boolean
  application_id: string
  public_key: string
  has_token: boolean
  guild_id: string
  allowed_users: string[]
  allowed_roles: string[]
  rules: Rule[]
  interactions_url: string
  invite_url: string | null
  last_status: string | null
}

type Guild = { id: string; name: string }
type Channel = { id: string; name: string; type: number | string; parent: string | null }
type Role = { id: string; name: string }

/** A rule being edited. `key` only exists in the browser so new rules (id "") keep their state. */
type DraftRule = Rule & { key: string }

type Draft = {
  enabled: boolean
  application_id: string
  public_key: string
  /** Empty means "keep the saved token". */
  bot_token: string
  guild_id: string
  allowed_users: string
  allowed_roles: string[]
  rules: DraftRule[]
}

/** A list the server gives us, or why it could not. */
type Remote<T> =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'ok'; items: T[] }
  | { state: 'error'; error: string }

const EVENTS: { id: string; label: string; hint: string }[] = [
  {
    id: 'session.done',
    label: 'All work finished',
    hint: 'The session and all its subagents are idle',
  },
  {
    id: 'subagents.done',
    label: 'All subagents finished',
    hint: 'Every subagent of a session is idle',
  },
  {
    id: 'permission.asked',
    label: 'Permission needed',
    hint: 'Posted with Allow, Always and Deny buttons',
  },
  { id: 'form.created', label: 'Question asked', hint: 'Posted with menus and buttons to answer' },
  { id: 'session.idle', label: 'Reply finished', hint: 'One reply is done' },
  { id: 'session.failed', label: 'Run failed', hint: 'A run ended with an error' },
  { id: 'session.interrupted', label: 'Run stopped', hint: 'Someone stopped a run' },
  { id: 'session.busy', label: 'Run started', hint: 'A session started working' },
]

const DEFAULT_EVENTS = ['session.done', 'permission.asked', 'form.created']

const errorText = (caught: unknown) => (caught instanceof Error ? caught.message : 'Request failed')

let nextKey = 0
const localKey = () => `new-${++nextKey}`

function toDraft(config: DiscordConfig): Draft {
  return {
    enabled: config.enabled,
    application_id: config.application_id,
    public_key: config.public_key,
    bot_token: '',
    guild_id: config.guild_id,
    allowed_users: config.allowed_users.join(', '),
    allowed_roles: config.allowed_roles,
    rules: config.rules.map((rule) => ({ ...rule, key: rule.id || localKey() })),
  }
}

const parseIds = (text: string) =>
  Array.from(
    new Set(
      text
        .split(/[\s,]+/)
        .map((v) => v.trim())
        .filter(Boolean),
    ),
  )

/** What the server would get, used both for saving and for spotting unsaved changes. */
function toBody(draft: Draft) {
  return {
    enabled: draft.enabled,
    application_id: draft.application_id.trim(),
    public_key: draft.public_key.trim(),
    guild_id: draft.guild_id.trim(),
    allowed_users: parseIds(draft.allowed_users),
    allowed_roles: draft.allowed_roles,
    rules: draft.rules.map(({ key: _key, ...rule }) => ({
      ...rule,
      name: rule.name.trim(),
      channel_id: rule.channel_id.trim(),
      mention: rule.mention.trim(),
    })),
    ...(draft.bot_token.trim() ? { bot_token: draft.bot_token.trim() } : {}),
  }
}

function statusTone(status: string | null): 'ok' | 'bad' | 'neutral' {
  if (!status) return 'neutral'
  if (/^(ok|sent|delivered|connected)\b|^HTTP 2\d\d/i.test(status)) return 'ok'
  if (/error|fail|invalid|denied|unauthori|forbidden|HTTP [45]\d\d/i.test(status)) return 'bad'
  return 'neutral'
}

const toggled = (list: string[], id: string, on: boolean) =>
  on ? Array.from(new Set([...list, id])) : list.filter((v) => v !== id)

export function DiscordSettings({ api, clients }: { api: SyncApi; clients: Client[] }) {
  const [config, setConfig] = useState<DiscordConfig | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [guilds, setGuilds] = useState<Remote<Guild>>({ state: 'idle' })
  const [channels, setChannels] = useState<Remote<Channel>>({ state: 'idle' })
  const [roles, setRoles] = useState<Remote<Role>>({ state: 'idle' })
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [testing, setTesting] = useState('')
  const [copied, setCopied] = useState(false)

  const apply = useCallback((next: DiscordConfig) => {
    setConfig(next)
    setDraft(toDraft(next))
  }, [])

  useEffect(() => {
    let live = true
    api<DiscordConfig>('/api/discord')
      .then((c) => live && apply(c))
      .catch((caught) => live && setError(errorText(caught)))
    return () => {
      live = false
    }
  }, [api, apply])

  const hasToken = !!config?.has_token
  const loadGuilds = useCallback(async () => {
    setGuilds({ state: 'loading' })
    try {
      setGuilds({ state: 'ok', items: await api<Guild[]>('/api/discord/guilds') })
    } catch (caught) {
      setGuilds({ state: 'error', error: errorText(caught) })
    }
  }, [api])

  useEffect(() => {
    if (hasToken) void loadGuilds()
    else setGuilds({ state: 'idle' })
  }, [hasToken, loadGuilds])

  const guildId = draft?.guild_id.trim() ?? ''
  useEffect(() => {
    if (!hasToken || !/^\d{5,25}$/.test(guildId)) {
      setChannels({ state: 'idle' })
      setRoles({ state: 'idle' })
      return
    }
    let live = true
    const base = `/api/discord/guilds/${encodeURIComponent(guildId)}`
    setChannels({ state: 'loading' })
    setRoles({ state: 'loading' })
    api<Channel[]>(`${base}/channels`)
      .then((items) => live && setChannels({ state: 'ok', items }))
      .catch((caught) => live && setChannels({ state: 'error', error: errorText(caught) }))
    api<Role[]>(`${base}/roles`)
      .then((items) => live && setRoles({ state: 'ok', items }))
      .catch((caught) => live && setRoles({ state: 'error', error: errorText(caught) }))
    return () => {
      live = false
    }
  }, [api, hasToken, guildId])

  const dirty = useMemo(
    () =>
      !!config &&
      !!draft &&
      JSON.stringify(toBody(draft)) !== JSON.stringify(toBody(toDraft(config))),
    [config, draft],
  )

  const channelOptions = useMemo<SelectOption[]>(() => {
    if (channels.state !== 'ok') return []
    return channels.items.map((c) => ({
      value: c.id,
      label: `# ${c.name}`,
      description: c.parent ?? undefined,
    }))
  }, [channels])

  if (!draft || !config) {
    return (
      <Block title="Discord">
        {error ? (
          <Notice tone="error">{error}</Notice>
        ) : (
          <span role="status">
            <Spinner /> Loading…
          </span>
        )}
      </Block>
    )
  }

  const set = (patch: Partial<Draft>) => setDraft({ ...draft, ...patch })
  const setRule = (key: string, patch: Partial<Rule>) =>
    set({ rules: draft.rules.map((r) => (r.key === key ? { ...r, ...patch } : r)) })

  const ruleProblem = (rule: DraftRule) =>
    !rule.channel_id.trim()
      ? 'Pick a channel.'
      : rule.events.length === 0
        ? 'Pick at least one event.'
        : ''
  const invalid = draft.rules.some((r) => ruleProblem(r))

  const save = async () => {
    if (saving || invalid) return
    setSaving(true)
    setError('')
    setNotice('')
    const hadToken = config.has_token
    try {
      const next = await api<DiscordConfig>('/api/discord', 'PUT', toBody(draft))
      apply(next)
      setOpen(new Set())
      setNotice('Discord settings saved')
      // A new token may see different servers.
      if (next.has_token && (draft.bot_token.trim() || !hadToken)) void loadGuilds()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setSaving(false)
    }
  }

  const remove = async () => {
    setError('')
    setNotice('')
    try {
      await api('/api/discord', 'DELETE')
      apply(await api<DiscordConfig>('/api/discord'))
      setNotice('Discord removed')
    } catch (caught) {
      setError(errorText(caught))
    }
  }

  const test = async (rule: DraftRule) => {
    setTesting(rule.key)
    setError('')
    setNotice('')
    try {
      const result = await api<{ ok: boolean; error?: string }>('/api/discord/test', 'POST', {
        channel_id: rule.channel_id.trim(),
      })
      if (result.ok) setNotice(`Test message sent to ${channelName(rule.channel_id)}.`)
      else setError(result.error ? `Test failed: ${result.error}` : 'Test failed.')
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setTesting('')
    }
  }

  const copyUrl = async () => {
    try {
      await navigator.clipboard.writeText(config.interactions_url)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      /* clipboard unavailable (insecure context); the field can still be selected */
    }
  }

  const addRule = () => {
    const key = localKey()
    set({
      rules: [
        ...draft.rules,
        {
          key,
          id: '',
          name: draft.rules.length ? `Rule ${draft.rules.length + 1}` : 'Notifications',
          events: DEFAULT_EVENTS,
          clients: [],
          channel_id: '',
          mention: '',
          subagents: false,
          enabled: true,
        },
      ],
    })
    setOpen(new Set([...open, key]))
  }

  const toggleOpen = (key: string) => {
    const next = new Set(open)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    setOpen(next)
  }

  function channelName(id: string) {
    const found = channels.state === 'ok' ? channels.items.find((c) => c.id === id) : undefined
    return found ? `#${found.name}` : id ? `channel ${id}` : 'no channel'
  }
  const clientName = (id: string) => clients.find((c) => c.id === id)?.name || id.slice(0, 8)

  const guildOptions: SelectOption[] =
    guilds.state === 'ok'
      ? guilds.items.map((g) => ({ value: g.id, label: g.name, description: g.id }))
      : []
  if (guildId && guilds.state === 'ok' && !guilds.items.some((g) => g.id === guildId))
    guildOptions.unshift({ value: guildId, label: 'Server not found', description: guildId })

  const nobodyCanAnswer = !draft.allowed_roles.length && !parseIds(draft.allowed_users).length
  const answersOn = draft.rules.some(
    (r) => r.enabled && r.events.some((e) => e === 'permission.asked' || e === 'form.created'),
  )

  return (
    <div className="osb-dc">
      <div className={'osb-dc-hero' + (config.enabled ? ' is-on' : '')}>
        <span className="osb-dc-mark" aria-hidden>
          <SiDiscord size={18} />
        </span>
        <span className="osb-dc-hero-text">
          <strong>Discord</strong>
          <small>
            Post notifications to channels and answer permissions and questions with buttons. No
            gateway connection needed.
          </small>
        </span>
        <span className="osb-dc-hero-tags">
          <Tag tone={config.enabled ? 'ok' : 'neutral'}>{config.enabled ? 'On' : 'Off'}</Tag>
          {config.last_status ? (
            <Tag tone={statusTone(config.last_status)}>Last: {config.last_status}</Tag>
          ) : (
            <Tag>Not sent yet</Tag>
          )}
        </span>
      </div>

      {error ? <Notice tone="error">{error}</Notice> : null}
      {notice ? <Notice tone="success">{notice}</Notice> : null}

      <Block
        title="Bot"
        hint="From your app in the Discord Developer Portal. The token is stored encrypted and never shown again."
      >
        <div className="osb-dc-grid">
          <label className="osb-dc-field">
            <span>Application ID</span>
            <input
              className="osb-input osb-mono"
              inputMode="numeric"
              autoComplete="off"
              spellCheck={false}
              placeholder="123456789012345678"
              value={draft.application_id}
              onChange={(e) => set({ application_id: e.target.value })}
            />
          </label>
          <label className="osb-dc-field">
            <span>Public key</span>
            <input
              className="osb-input osb-mono"
              autoComplete="off"
              spellCheck={false}
              placeholder="64 hex characters"
              value={draft.public_key}
              onChange={(e) => set({ public_key: e.target.value })}
            />
          </label>
        </div>
        <label className="osb-dc-field">
          <span>Bot token</span>
          <input
            className="osb-input osb-mono"
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            placeholder={config.has_token ? 'Saved — leave empty to keep' : 'Paste the bot token'}
            value={draft.bot_token}
            onChange={(e) => set({ bot_token: e.target.value })}
          />
        </label>

        <div className="osb-dc-field">
          <span>Interactions Endpoint URL</span>
          <div className="osb-dc-copy">
            <input
              className="osb-input osb-mono"
              readOnly
              aria-label="Interactions Endpoint URL"
              value={config.interactions_url}
              onFocus={(e) => e.currentTarget.select()}
            />
            <Btn
              size="xs"
              variant="outline"
              icon={copied ? <LuCheck {...ICON_SMALL} /> : <LuCopy {...ICON_SMALL} />}
              disabled={!config.interactions_url}
              onClick={() => void copyUrl()}
            >
              {copied ? 'Copied' : 'Copy'}
            </Btn>
          </div>
          <small>
            Paste into Discord Developer Portal → General Information → Interactions Endpoint URL.
          </small>
        </div>

        <div className="osb-dc-row">
          <Check
            className="osb-dc-check"
            checked={draft.enabled}
            onChange={(c) => set({ enabled: c })}
          >
            Send notifications to Discord
          </Check>
          {config.invite_url ? (
            <a
              className="osb-btn osb-btn-outline osb-btn-xs"
              href={config.invite_url}
              target="_blank"
              rel="noreferrer"
            >
              <LuExternalLink {...ICON_SMALL} />
              <span className="osb-btn-label">Add bot to server</span>
            </a>
          ) : null}
        </div>
      </Block>

      <Block title="Server" hint="The Discord server the bot posts in, and who may answer from it.">
        {!config.has_token ? (
          <Notice tone="info">Save the bot token first to pick a server and channels.</Notice>
        ) : null}
        <div className="osb-dc-field">
          <span>Server</span>
          {guilds.state === 'ok' && guilds.items.length ? (
            <div className="osb-dc-copy">
              <Select
                label="Discord server"
                className="osb-dc-select"
                width="100%"
                placeholder="Choose a server…"
                value={guildId}
                options={guildOptions}
                onChange={(v) => set({ guild_id: v })}
              />
              <Btn
                size="xs"
                variant="ghost"
                icon={<LuRefreshCw {...ICON_SMALL} />}
                aria-label="Reload servers"
                title="Reload servers"
                onClick={() => void loadGuilds()}
              />
            </div>
          ) : (
            <>
              <input
                className="osb-input osb-mono"
                inputMode="numeric"
                autoComplete="off"
                spellCheck={false}
                placeholder="Server ID"
                aria-label="Server ID"
                value={draft.guild_id}
                onChange={(e) => set({ guild_id: e.target.value })}
              />
              {guilds.state === 'loading' ? (
                <small>
                  <Spinner /> Loading servers…
                </small>
              ) : guilds.state === 'error' ? (
                <small className="osb-field-error">
                  Could not load servers: {guilds.error}. Enter the ID instead.
                </small>
              ) : guilds.state === 'ok' ? (
                <small>
                  The bot is not in any server yet.
                  {config.invite_url ? ' Use “Add bot to server” above.' : ''}
                </small>
              ) : null}
            </>
          )}
        </div>

        <fieldset className="osb-dc-set">
          <legend>Who can answer from Discord</legend>
          {roles.state === 'ok' ? (
            roles.items.length ? (
              <div className="osb-dc-checks">
                {roles.items.map((role) => (
                  <Check
                    key={role.id}
                    className="osb-dc-check"
                    checked={draft.allowed_roles.includes(role.id)}
                    onChange={(c) =>
                      set({ allowed_roles: toggled(draft.allowed_roles, role.id, c) })
                    }
                  >
                    @{role.name}
                  </Check>
                ))}
              </div>
            ) : (
              <small>This server has no roles to pick.</small>
            )
          ) : roles.state === 'loading' ? (
            <small>
              <Spinner /> Loading roles…
            </small>
          ) : roles.state === 'error' ? (
            <small className="osb-field-error">Could not load roles: {roles.error}</small>
          ) : (
            <small>Pick a server to choose roles.</small>
          )}
          {/* Roles saved earlier that this server no longer lists stay visible so they can be removed. */}
          {draft.allowed_roles
            .filter((id) => roles.state !== 'ok' || !roles.items.some((r) => r.id === id))
            .map((id) => (
              <Check
                key={id}
                className="osb-dc-check"
                checked
                onChange={() => set({ allowed_roles: toggled(draft.allowed_roles, id, false) })}
              >
                Role <code>{id}</code>
              </Check>
            ))}
          <label className="osb-dc-field">
            <span>User IDs</span>
            <input
              className="osb-input osb-mono"
              autoComplete="off"
              spellCheck={false}
              placeholder="123456789012345678, 234567890123456789"
              value={draft.allowed_users}
              onChange={(e) => set({ allowed_users: e.target.value })}
            />
            <small>
              Separate with commas or spaces. Copy IDs with Developer Mode on in Discord.
            </small>
          </label>
        </fieldset>
        {nobodyCanAnswer ? (
          <Notice tone="warning">
            Nobody can answer from Discord until you allow a role or user.
          </Notice>
        ) : null}
      </Block>

      <Block
        title="Rules"
        hint="Each rule sends chosen events to one channel. Permission and question messages get buttons to answer."
      >
        {draft.rules.length === 0 ? <Empty>No rules yet. Add one to start sending.</Empty> : null}
        {draft.rules.length ? (
          <ul className="osb-dc-rules">
            {draft.rules.map((rule) => {
              const expanded = open.has(rule.key)
              const problem = ruleProblem(rule)
              const options =
                rule.channel_id && !channelOptions.some((o) => o.value === rule.channel_id)
                  ? [
                      {
                        value: rule.channel_id,
                        label: 'Unknown channel',
                        description: rule.channel_id,
                      },
                      ...channelOptions,
                    ]
                  : channelOptions
              return (
                <li
                  key={rule.key}
                  className={
                    'osb-dc-rule' + (rule.enabled ? '' : ' is-off') + (expanded ? ' is-open' : '')
                  }
                >
                  <div className="osb-dc-rule-head">
                    <button
                      type="button"
                      className="osb-dc-rule-toggle"
                      aria-expanded={expanded}
                      onClick={() => toggleOpen(rule.key)}
                    >
                      <LuChevronDown {...ICON_SMALL} className="osb-ico osb-dc-chevron" />
                      <span className="osb-dc-rule-title">
                        <strong>{rule.name.trim() || 'Untitled rule'}</strong>
                        <small>
                          {channelName(rule.channel_id)} ·{' '}
                          {rule.events.length
                            ? rule.events
                                .map((id) => EVENTS.find((e) => e.id === id)?.label ?? id)
                                .join(', ')
                            : 'no events'}
                        </small>
                      </span>
                    </button>
                    <span className="osb-dc-rule-tags">
                      {!rule.enabled ? <Tag>Off</Tag> : null}
                      {!rule.id ? <Tag tone="warn">Not saved</Tag> : null}
                      {problem ? <Tag tone="bad">Needs setup</Tag> : null}
                    </span>
                  </div>

                  {expanded ? (
                    <div className="osb-dc-rule-body">
                      <div className="osb-dc-grid">
                        <label className="osb-dc-field">
                          <span>Name</span>
                          <input
                            className="osb-input"
                            autoComplete="off"
                            placeholder="Notifications"
                            value={rule.name}
                            onChange={(e) => setRule(rule.key, { name: e.target.value })}
                          />
                        </label>
                        <div className="osb-dc-field">
                          <span>Channel</span>
                          {channels.state === 'ok' && channels.items.length ? (
                            <Select
                              label="Channel"
                              className="osb-dc-select"
                              width="100%"
                              placeholder="Choose a channel…"
                              value={rule.channel_id}
                              options={options}
                              onChange={(v) => setRule(rule.key, { channel_id: v })}
                            />
                          ) : (
                            <input
                              className="osb-input osb-mono"
                              inputMode="numeric"
                              autoComplete="off"
                              spellCheck={false}
                              placeholder="Channel ID"
                              aria-label="Channel ID"
                              aria-invalid={!rule.channel_id.trim()}
                              value={rule.channel_id}
                              onChange={(e) => setRule(rule.key, { channel_id: e.target.value })}
                            />
                          )}
                          {channels.state === 'error' ? (
                            <small className="osb-field-error">
                              Could not load channels: {channels.error}
                            </small>
                          ) : channels.state === 'loading' ? (
                            <small>
                              <Spinner /> Loading channels…
                            </small>
                          ) : null}
                        </div>
                      </div>

                      <fieldset className="osb-dc-set">
                        <legend>Send when</legend>
                        <div className="osb-dc-checks">
                          {EVENTS.map((event) => (
                            <Check
                              key={event.id}
                              className="osb-dc-check"
                              title={event.hint}
                              checked={rule.events.includes(event.id)}
                              onChange={(c) =>
                                setRule(rule.key, { events: toggled(rule.events, event.id, c) })
                              }
                            >
                              <span className="osb-dc-event">
                                {event.label}
                                <small>{event.hint}</small>
                              </span>
                            </Check>
                          ))}
                        </div>
                      </fieldset>

                      {clients.length ? (
                        <fieldset className="osb-dc-set">
                          <legend>Computers</legend>
                          <div className="osb-dc-checks">
                            <Check
                              className="osb-dc-check"
                              checked={rule.clients.length === 0}
                              onChange={() => setRule(rule.key, { clients: [] })}
                            >
                              All computers
                            </Check>
                            {clients.map((client) => (
                              <Check
                                key={client.id}
                                className="osb-dc-check"
                                checked={rule.clients.includes(client.id)}
                                onChange={(c) =>
                                  setRule(rule.key, {
                                    clients: toggled(rule.clients, client.id, c),
                                  })
                                }
                              >
                                {clientName(client.id)}
                              </Check>
                            ))}
                          </div>
                        </fieldset>
                      ) : null}

                      <div className="osb-dc-grid">
                        <label className="osb-dc-field">
                          <span>Mention</span>
                          <input
                            className="osb-input osb-mono"
                            autoComplete="off"
                            spellCheck={false}
                            placeholder="@here or <@&roleId>"
                            value={rule.mention}
                            onChange={(e) => setRule(rule.key, { mention: e.target.value })}
                          />
                        </label>
                        <div className="osb-dc-toggles">
                          <Check
                            className="osb-dc-check"
                            checked={rule.subagents}
                            onChange={(c) => setRule(rule.key, { subagents: c })}
                          >
                            Include subagent sessions
                          </Check>
                          <Check
                            className="osb-dc-check"
                            checked={rule.enabled}
                            onChange={(c) => setRule(rule.key, { enabled: c })}
                          >
                            Rule on
                          </Check>
                        </div>
                      </div>

                      {problem ? <small className="osb-field-error">{problem}</small> : null}

                      <div className="osb-dc-rule-actions">
                        <Btn
                          size="xs"
                          variant="outline"
                          icon={<LuSend {...ICON_SMALL} />}
                          loading={testing === rule.key}
                          disabled={!!testing || !rule.channel_id.trim() || !config.has_token}
                          title={config.has_token ? undefined : 'Save the bot token first'}
                          onClick={() => void test(rule)}
                        >
                          Send test
                        </Btn>
                        <ConfirmButton
                          label="Delete"
                          confirmLabel="Delete rule"
                          onConfirm={() =>
                            set({ rules: draft.rules.filter((r) => r.key !== rule.key) })
                          }
                        />
                      </div>
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        ) : null}
        <div>
          <Btn variant="outline" icon={<LuPlus {...ICON_SMALL} />} onClick={addRule}>
            Add rule
          </Btn>
        </div>
        {answersOn && nobodyCanAnswer && draft.rules.length ? (
          <small className="osb-dc-muted">
            Permission and question messages will show, but their buttons won’t work for anyone yet.
          </small>
        ) : null}
      </Block>

      <div className={'osb-dc-savebar' + (dirty ? ' is-dirty' : '')}>
        <span className="osb-dc-savebar-text">
          {invalid
            ? 'Finish the rules marked “Needs setup”.'
            : dirty
              ? 'You have unsaved changes.'
              : 'All changes saved.'}
        </span>
        {dirty ? (
          <Btn variant="ghost" disabled={saving} onClick={() => apply(config)}>
            Discard
          </Btn>
        ) : null}
        <Btn
          variant="primary"
          loading={saving}
          disabled={!dirty || invalid}
          onClick={() => void save()}
        >
          Save
        </Btn>
      </div>

      <Block title="Remove Discord" hint="Deletes the bot token, server and all rules.">
        <div>
          <ConfirmButton
            label="Remove Discord"
            confirmLabel="Remove everything"
            onConfirm={() => void remove()}
          />
        </div>
      </Block>
    </div>
  )
}
