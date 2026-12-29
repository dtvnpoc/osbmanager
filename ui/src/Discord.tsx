import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  LuCheck,
  LuChevronDown,
  LuCopy,
  LuExternalLink,
  LuPencil,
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

/** What the main Save sends (steps 2 and 3), also used to spot unsaved changes. */
function toBody(draft: Draft) {
  return {
    enabled: draft.enabled,
    guild_id: draft.guild_id.trim(),
    allowed_users: parseIds(draft.allowed_users),
    allowed_roles: draft.allowed_roles,
    rules: draft.rules.map(({ key: _key, ...rule }) => ({
      ...rule,
      name: rule.name.trim(),
      channel_id: rule.channel_id.trim(),
      mention: rule.mention.trim(),
    })),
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

type StepState = 'done' | 'active' | 'locked'

/** One numbered setup step: done steps get a check, locked ones are dimmed until the previous is done. */
function Step({
  n,
  title,
  hint,
  state,
  right,
  children,
}: {
  n: number
  title: string
  hint?: ReactNode
  state: StepState
  right?: ReactNode
  children?: ReactNode
}) {
  return (
    <section className={'osb-dc-step is-' + state} aria-label={`Step ${n}: ${title}`}>
      <div className="osb-dc-step-head">
        <span className="osb-dc-step-num" aria-hidden>
          {state === 'done' ? <LuCheck size={13} /> : n}
        </span>
        <span className="osb-dc-step-title">
          <strong>{title}</strong>
          {hint ? <small>{hint}</small> : null}
        </span>
        {right ? <span className="osb-dc-step-right">{right}</span> : null}
      </div>
      {children ? <div className="osb-dc-step-body">{children}</div> : null}
    </section>
  )
}

type Bot = { application_id: string; public_key: string; bot_token: string }
const toBot = (c: DiscordConfig): Bot => ({
  application_id: c.application_id,
  public_key: c.public_key,
  bot_token: '',
})

export function DiscordSettings({ api, clients }: { api: SyncApi; clients: Client[] }) {
  const [config, setConfig] = useState<DiscordConfig | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [bot, setBot] = useState<Bot>({ application_id: '', public_key: '', bot_token: '' })
  const [botOpen, setBotOpen] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [botError, setBotError] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [guilds, setGuilds] = useState<Remote<Guild>>({ state: 'idle' })
  const [channels, setChannels] = useState<Remote<Channel>>({ state: 'idle' })
  const [roles, setRoles] = useState<Remote<Role>>({ state: 'idle' })
  /** Bumped when the token changes, so server lists load again. */
  const [tokenRev, setTokenRev] = useState(0)
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [testing, setTesting] = useState('')
  const [copied, setCopied] = useState(false)

  const loadGuilds = useCallback(async () => {
    setGuilds({ state: 'loading' })
    try {
      const items = await api<Guild[]>('/api/discord/guilds')
      setGuilds({ state: 'ok', items })
      // Only one server: pick it, so the next step is one Save away.
      if (items.length === 1)
        setDraft((d) =>
          d && !d.guild_id.trim() ? { ...d, guild_id: items[0].id, enabled: true } : d,
        )
    } catch (caught) {
      setGuilds({ state: 'error', error: errorText(caught) })
    }
  }, [api])

  const apply = useCallback((next: DiscordConfig) => {
    setConfig(next)
    setDraft(toDraft(next))
    setBot(toBot(next))
    setBotOpen(!next.has_token)
  }, [])

  useEffect(() => {
    let live = true
    api<DiscordConfig>('/api/discord')
      .then((c) => {
        if (!live) return
        apply(c)
        if (c.has_token) void loadGuilds()
      })
      .catch((caught) => live && setError(errorText(caught)))
    return () => {
      live = false
    }
  }, [api, apply, loadGuilds])

  const hasToken = !!config?.has_token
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
  }, [api, hasToken, guildId, tokenRev])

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

  const botReady =
    !!bot.application_id.trim() && !!bot.public_key.trim() && (hasToken || !!bot.bot_token.trim())
  const botChanged =
    bot.application_id.trim() !== config.application_id ||
    bot.public_key.trim() !== config.public_key ||
    !!bot.bot_token.trim()

  const connect = async () => {
    if (connecting || !botReady) return
    setConnecting(true)
    setBotError('')
    setError('')
    setNotice('')
    try {
      const next = await api<DiscordConfig>('/api/discord', 'PUT', {
        application_id: bot.application_id.trim(),
        public_key: bot.public_key.trim(),
        ...(bot.bot_token.trim() ? { bot_token: bot.bot_token.trim() } : {}),
      })
      // Keep unsaved server/rule edits; this request did not touch them.
      setConfig(next)
      setBot(toBot(next))
      setBotOpen(!next.has_token)
      if (next.has_token) {
        setTokenRev((n) => n + 1)
        void loadGuilds()
      }
      setNotice('Bot connected. Now pick a server.')
    } catch (caught) {
      setBotError(errorText(caught))
    } finally {
      setConnecting(false)
    }
  }

  const save = async () => {
    if (saving || invalid) return
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const next = await api<DiscordConfig>('/api/discord', 'PUT', toBody(draft))
      setConfig(next)
      setDraft(toDraft(next))
      setOpen(new Set())
      setNotice('Discord settings saved')
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setSaving(false)
    }
  }

  const remove = async () => {
    setError('')
    setNotice('')
    setBotError('')
    try {
      await api('/api/discord', 'DELETE')
      apply(await api<DiscordConfig>('/api/discord'))
      setGuilds({ state: 'idle' })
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
    guilds.state === 'ok' ? guilds.items.map((g) => ({ value: g.id, label: g.name })) : []
  if (guildId && guilds.state === 'ok' && !guilds.items.some((g) => g.id === guildId))
    guildOptions.unshift({
      value: guildId,
      label: 'Server not found',
      description: `${guildId} · the bot is not in it`,
    })
  const guildName =
    guilds.state === 'ok' ? guilds.items.find((g) => g.id === guildId)?.name : undefined

  const nobodyCanAnswer = !draft.allowed_roles.length && !parseIds(draft.allowed_users).length
  const answersOn = draft.rules.some(
    (r) => r.enabled && r.events.some((e) => e === 'permission.asked' || e === 'form.created'),
  )

  const step1: StepState = hasToken ? 'done' : 'active'
  const step2: StepState = !hasToken ? 'locked' : config.guild_id && guildId ? 'done' : 'active'
  const step3: StepState = !hasToken || !guildId ? 'locked' : 'active'
  const configured = hasToken || !!config.application_id || !!config.public_key

  const inviteLink = (label: string, primary = false) =>
    config.invite_url ? (
      <a
        className={
          'osb-btn osb-btn-xs osb-dc-link ' + (primary ? 'osb-btn-primary' : 'osb-btn-outline')
        }
        href={config.invite_url}
        target="_blank"
        rel="noreferrer"
      >
        <LuExternalLink {...ICON_SMALL} />
        <span className="osb-btn-label">{label}</span>
      </a>
    ) : null

  const endpoint = (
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
        {hasToken
          ? 'Paste into Discord Developer Portal → General Information → Interactions Endpoint URL, so buttons work.'
          : 'After connecting, paste this into Developer Portal → General Information → Interactions Endpoint URL.'}
      </small>
    </div>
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
          ) : hasToken ? (
            <Tag>Not sent yet</Tag>
          ) : null}
        </span>
      </div>

      {error ? <Notice tone="error">{error}</Notice> : null}
      {notice ? <Notice tone="success">{notice}</Notice> : null}

      <Step
        n={1}
        title="Connect the bot"
        state={botOpen ? 'active' : step1}
        hint={
          botOpen
            ? 'From your app in the Discord Developer Portal. The token is stored encrypted and never shown again.'
            : `Bot connected · App ${config.application_id.slice(0, 6)}…`
        }
        right={
          hasToken && !botOpen ? (
            <Btn
              size="xs"
              variant="outline"
              icon={<LuPencil {...ICON_SMALL} />}
              onClick={() => setBotOpen(true)}
            >
              Change
            </Btn>
          ) : null
        }
      >
        {botOpen ? (
          <>
            <div className="osb-dc-grid">
              <label className="osb-dc-field">
                <span>Application ID</span>
                <input
                  className="osb-input osb-mono"
                  inputMode="numeric"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="General Information → Application ID"
                  value={bot.application_id}
                  onChange={(e) => setBot({ ...bot, application_id: e.target.value })}
                />
              </label>
              <label className="osb-dc-field">
                <span>Public key</span>
                <input
                  className="osb-input osb-mono"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="General Information → Public Key (64 hex characters)"
                  value={bot.public_key}
                  onChange={(e) => setBot({ ...bot, public_key: e.target.value })}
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
                placeholder={
                  hasToken ? 'Saved — leave empty to keep' : 'Bot → Reset Token, then paste'
                }
                value={bot.bot_token}
                onChange={(e) => setBot({ ...bot, bot_token: e.target.value })}
              />
            </label>
            {botError ? <Notice tone="error">{botError}</Notice> : null}
            <div className="osb-dc-actions">
              {hasToken ? (
                <Btn
                  variant="ghost"
                  disabled={connecting}
                  onClick={() => {
                    setBot(toBot(config))
                    setBotError('')
                    setBotOpen(false)
                  }}
                >
                  Cancel
                </Btn>
              ) : null}
              <Btn
                variant="primary"
                loading={connecting}
                disabled={!botReady || (hasToken && !botChanged)}
                onClick={() => void connect()}
              >
                Save and connect
              </Btn>
            </div>
          </>
        ) : null}
        {hasToken ? endpoint : null}
      </Step>

      <Step
        n={2}
        title="Server and channels"
        state={step2}
        hint={
          step2 === 'locked'
            ? 'Available after the bot is connected.'
            : 'Pick the server the bot posts in, and who may answer from it.'
        }
      >
        {hasToken ? (
          <>
            <div className="osb-dc-field">
              <span>Server</span>
              {guilds.state === 'loading' || guilds.state === 'idle' ? (
                <small>
                  <Spinner /> Loading the bot’s servers…
                </small>
              ) : guilds.state === 'error' ? (
                <>
                  <Notice tone="error">Could not load servers: {guilds.error}</Notice>
                  <div className="osb-dc-copy">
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
                    <Btn
                      size="xs"
                      variant="outline"
                      icon={<LuRefreshCw {...ICON_SMALL} />}
                      onClick={() => void loadGuilds()}
                    >
                      Retry
                    </Btn>
                  </div>
                  <small>Or enter the server ID by hand.</small>
                </>
              ) : guilds.items.length === 0 ? (
                <div className="osb-dc-invite">
                  <strong>The bot is not in any server yet.</strong>
                  <small>
                    Add it to your server, then come back and refresh.
                    {config.invite_url ? '' : ' Set the Application ID to get an invite link.'}
                  </small>
                  <div className="osb-dc-actions osb-dc-actions-start">
                    {inviteLink('Add bot to server', true)}
                    <Btn
                      size="xs"
                      variant="outline"
                      icon={<LuRefreshCw {...ICON_SMALL} />}
                      onClick={() => void loadGuilds()}
                    >
                      Refresh
                    </Btn>
                  </div>
                </div>
              ) : (
                <>
                  <div className="osb-dc-copy">
                    <Select
                      label="Discord server"
                      className="osb-dc-select"
                      width="100%"
                      placeholder="Choose a server…"
                      value={guildId}
                      options={guildOptions}
                      // The first server picked also turns sending on; later changes keep the switch.
                      onChange={(v) =>
                        set({ guild_id: v, ...(config.guild_id ? {} : { enabled: true }) })
                      }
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
                  <small className="osb-dc-row-small">
                    <span>Not listed?</span>
                    {inviteLink('Add bot to another server')}
                  </small>
                </>
              )}
            </div>

            {guildId ? (
              <>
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
                  ) : null}
                  {/* Roles saved earlier that this server no longer lists stay visible so they can be removed. */}
                  {roles.state === 'ok'
                    ? draft.allowed_roles
                        .filter((id) => !roles.items.some((r) => r.id === id))
                        .map((id) => (
                          <Check
                            key={id}
                            className="osb-dc-check"
                            checked
                            onChange={() =>
                              set({ allowed_roles: toggled(draft.allowed_roles, id, false) })
                            }
                          >
                            Role <code>{id}</code>
                          </Check>
                        ))
                    : null}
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
              </>
            ) : null}
          </>
        ) : null}
      </Step>

      <Step
        n={3}
        title="Rules"
        state={step3}
        hint={
          step3 === 'locked'
            ? 'Available after you pick a server.'
            : `Each rule sends chosen events to one channel${guildName ? ` in ${guildName}` : ''}. Permission and question messages get buttons to answer.`
        }
      >
        {step3 !== 'locked' ? (
          <>
            <Check
              className="osb-dc-check osb-dc-master"
              checked={draft.enabled}
              onChange={(c) => set({ enabled: c })}
            >
              <span className="osb-dc-event">
                Send notifications to Discord
                <small>Turn off to pause every rule.</small>
              </span>
            </Check>
            {draft.rules.length === 0 ? (
              <Empty>No rules yet. Add one to start sending.</Empty>
            ) : (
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
                        'osb-dc-rule' +
                        (rule.enabled ? '' : ' is-off') +
                        (expanded ? ' is-open' : '')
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
                              ) : channels.state === 'loading' || channels.state === 'idle' ? (
                                <small>
                                  <Spinner /> Loading channels…
                                </small>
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
                                  onChange={(e) =>
                                    setRule(rule.key, { channel_id: e.target.value })
                                  }
                                />
                              )}
                              {channels.state === 'error' ? (
                                <small className="osb-field-error">
                                  Could not load channels: {channels.error}. Enter the ID instead.
                                </small>
                              ) : channels.state === 'ok' && !channels.items.length ? (
                                <small>The bot can’t see any text channels in this server.</small>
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
                                    setRule(rule.key, {
                                      events: toggled(rule.events, event.id, c),
                                    })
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
                              disabled={!!testing || !rule.channel_id.trim()}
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
            )}
            <div>
              <Btn variant="outline" icon={<LuPlus {...ICON_SMALL} />} onClick={addRule}>
                Add rule
              </Btn>
            </div>
            {answersOn && nobodyCanAnswer && draft.rules.length ? (
              <small className="osb-dc-muted">
                Permission and question messages will show, but their buttons won’t work for anyone
                yet.
              </small>
            ) : null}
          </>
        ) : null}
      </Step>

      {hasToken ? (
        <div className={'osb-dc-savebar' + (dirty ? ' is-dirty' : '')}>
          <span className="osb-dc-savebar-text">
            {invalid
              ? 'Finish the rules marked “Needs setup”.'
              : dirty
                ? 'You have unsaved changes.'
                : !config.guild_id
                  ? 'Pick a server, then save.'
                  : 'All changes saved.'}
          </span>
          {dirty ? (
            <Btn
              variant="ghost"
              disabled={saving}
              onClick={() => {
                setDraft(toDraft(config))
                setOpen(new Set())
              }}
            >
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
      ) : null}

      {configured ? (
        <Block title="Remove Discord" hint="Deletes the bot token, server and all rules.">
          <div>
            <ConfirmButton
              label="Remove Discord"
              confirmLabel="Remove everything"
              onConfirm={() => void remove()}
            />
          </div>
        </Block>
      ) : null}
    </div>
  )
}
