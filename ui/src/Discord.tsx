import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  LuCheck,
  LuChevronDown,
  LuCopy,
  LuExternalLink,
  LuPlus,
  LuRefreshCw,
  LuSend,
  LuX,
} from 'react-icons/lu'
import { SiDiscord } from 'react-icons/si'
import type { Client, SyncApi } from './types'
import {
  Block,
  Btn,
  Check,
  ConfirmButton,
  Empty,
  ICON_SMALL,
  Notice,
  Picker,
  Spinner,
  Tag,
  type PickItem,
} from './ui'
import { Select, type SelectOption } from './Select'

/** Server errors may carry a Discord portal link: make it clickable. */
function linkify(text: string) {
  return text.split(/(https:\/\/discord\.com\/\S+)/).map((part, i) =>
    i % 2 ? (
      <a
        key={i}
        href={part}
        target="_blank"
        rel="noreferrer noopener"
        style={{ textDecoration: 'underline' }}
      >
        Open General Information
      </a>
    ) : (
      part.replace(/ Open $/, ' ')
    ),
  )
}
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
/** `color` is an RGB integer; 0 means the role has no colour. */
type Role = { id: string; name: string; color?: number }

/** A rule being edited. `key` only exists in the browser so new rules (id "") keep their state. */
type DraftRule = Rule & { key: string }

type Draft = {
  enabled: boolean
  guild_id: string
  allowed_users: string[]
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
    allowed_users: config.allowed_users,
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
    allowed_users: draft.allowed_users,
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

type Bot = { application_id: string; public_key: string; bot_token: string }
const toBot = (c: DiscordConfig): Bot => ({
  application_id: c.application_id,
  public_key: c.public_key,
  bot_token: '',
})

type Page = 'bot' | 'server' | 'notifications'
const PAGES: { id: Page; label: string }[] = [
  { id: 'bot', label: 'Bot' },
  { id: 'server', label: 'Server' },
  { id: 'notifications', label: 'Notifications' },
]

/** What the Server page saves. */
const serverBody = (d: Draft) => ({
  guild_id: d.guild_id.trim(),
  allowed_users: d.allowed_users,
  allowed_roles: d.allowed_roles,
  enabled: d.enabled,
})
/** What the Notifications page saves. */
const rulesBody = (d: Draft) => ({ rules: toBody(d).rules })
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** Discord role colour as CSS; 0 (no colour) gets the neutral dot. */
const roleColor = (color?: number) =>
  color ? `#${color.toString(16).padStart(6, '0')}` : 'var(--faint)'

function RoleDot({ color }: { color?: number }) {
  return <span className="osb-dc-dot" style={{ background: roleColor(color) }} aria-hidden />
}

/** `@Admins`; the server's @everyone role already carries its @. */
const roleLabel = (r: Role, guildId: string) =>
  r.id === guildId ? '@everyone' : `@${r.name.replace(/^@/, '')}`

/** Multi-select of server roles: chips plus a searchable picker. ID entry only when loading fails. */
function RolePicker({
  roles,
  guildId,
  value,
  onChange,
}: {
  roles: Remote<Role>
  guildId: string
  value: string[]
  onChange: (ids: string[]) => void
}) {
  const [open, setOpen] = useState(false)
  if (roles.state === 'error')
    return (
      <>
        <small className="osb-field-error">
          Could not load roles: {roles.error}. Enter role IDs instead.
        </small>
        <IdChips label="Role ID" value={value} onChange={onChange} />
      </>
    )
  if (roles.state !== 'ok')
    return (
      <small>
        <Spinner /> Loading roles…
      </small>
    )
  const byId = new Map(roles.items.map((r) => [r.id, r]))
  // @everyone (id = server id) first: picking it lets anyone in the server answer.
  const sorted = [
    ...roles.items.filter((r) => r.id === guildId),
    ...roles.items.filter((r) => r.id !== guildId),
  ]
  const items: PickItem[] = sorted.map((r) => ({
    id: r.id,
    label: r.id === guildId ? '@everyone anyone in the server' : r.name,
    title: (
      <span className="osb-dc-role-opt">
        <RoleDot color={r.color} />
        {roleLabel(r, guildId)}
        {r.id === guildId ? <small>(anyone in the server)</small> : null}
      </span>
    ),
    right: value.includes(r.id) ? <LuCheck {...ICON_SMALL} /> : undefined,
    active: value.includes(r.id),
    onSelect: () => onChange(toggled(value, r.id, !value.includes(r.id))),
  }))
  return (
    <div className="osb-dc-multi">
      <div className="osb-dc-chips">
        {value.map((id) => {
          const role = byId.get(id)
          return (
            <span key={id} className={'osb-dc-chip' + (role ? '' : ' is-missing')}>
              <RoleDot color={role?.color} />
              <span className="osb-dc-chip-text">
                {role ? roleLabel(role, guildId) : `Role ${id} (not in this server)`}
              </span>
              <button
                type="button"
                className="osb-dc-chip-x"
                aria-label={`Remove ${role ? role.name : id}`}
                onClick={() => onChange(value.filter((v) => v !== id))}
              >
                <LuX size={12} />
              </button>
            </span>
          )
        })}
        {roles.items.length ? (
          <button
            type="button"
            className="osb-dc-chip-add"
            aria-haspopup="dialog"
            onClick={() => setOpen(true)}
          >
            <LuPlus size={12} /> {value.length ? 'Add role' : 'Choose roles…'}
          </button>
        ) : (
          <small>This server has no roles to pick.</small>
        )}
      </div>
      {open ? (
        <Picker
          title="Roles that can answer"
          placement="dropdown"
          className="osb-dc-role-pop"
          placeholder="Search roles…"
          empty="No matching roles"
          items={items}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </div>
  )
}

/** Chip input for Discord IDs (users, or roles when they can't be listed). Enter, comma or space adds. */
function IdChips({
  label,
  value,
  onChange,
}: {
  label: string
  value: string[]
  onChange: (ids: string[]) => void
}) {
  const [text, setText] = useState('')
  const [bad, setBad] = useState(false)
  const commit = (raw: string) => {
    const ids = parseIds(raw)
    if (!ids.length) return true
    const ok = ids.filter((id) => /^\d{15,25}$/.test(id))
    if (ok.length) onChange(Array.from(new Set([...value, ...ok])))
    setBad(ok.length !== ids.length)
    return ok.length === ids.length
  }
  return (
    <div className={'osb-dc-chipbox' + (bad ? ' is-bad' : '')}>
      {value.map((id) => (
        <span key={id} className="osb-dc-chip">
          <span className="osb-dc-chip-text osb-mono">{id}</span>
          <button
            type="button"
            className="osb-dc-chip-x"
            aria-label={`Remove ${id}`}
            onClick={() => onChange(value.filter((v) => v !== id))}
          >
            <LuX size={12} />
          </button>
        </span>
      ))}
      <input
        className="osb-dc-chipbox-input osb-mono"
        inputMode="numeric"
        autoComplete="off"
        spellCheck={false}
        aria-label={label}
        aria-invalid={bad}
        placeholder={value.length ? 'Add another…' : 'Paste an ID and press Enter'}
        value={text}
        onChange={(e) => {
          const v = e.target.value
          setBad(false)
          if (/[\s,]$/.test(v)) {
            if (commit(v)) setText('')
          } else setText(v)
        }}
        onPaste={(e) => {
          const pasted = e.clipboardData.getData('text')
          if (/[\s,]/.test(pasted.trim()) || /^\d{15,25}$/.test(pasted.trim())) {
            e.preventDefault()
            if (commit(text + pasted)) setText('')
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            if (commit(text)) setText('')
          } else if (e.key === 'Backspace' && !text && value.length) {
            onChange(value.slice(0, -1))
          }
        }}
        onBlur={() => {
          if (commit(text)) setText('')
        }}
      />
      {bad ? <small className="osb-field-error">IDs are 15 to 25 digits.</small> : null}
    </div>
  )
}

export function DiscordSettings({ api, clients }: { api: SyncApi; clients: Client[] }) {
  const [config, setConfig] = useState<DiscordConfig | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [bot, setBot] = useState<Bot>({ application_id: '', public_key: '', bot_token: '' })
  const [page, setPage] = useState<Page>('server')
  const [busy, setBusy] = useState<'' | Page>('')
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
      // Only one server: pick it, so the Server page is one Save away.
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
    setPage(next.guild_id ? 'notifications' : 'server')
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
  const savedGuild = config?.guild_id ?? ''
  const pickedGuild = draft?.guild_id.trim() ?? ''

  // Roles follow the server picked on the Server page (saved or not).
  useEffect(() => {
    if (!hasToken || !/^\d{5,25}$/.test(pickedGuild)) {
      setRoles({ state: 'idle' })
      return
    }
    let live = true
    setRoles({ state: 'loading' })
    api<Role[]>(`/api/discord/guilds/${encodeURIComponent(pickedGuild)}/roles`)
      .then((items) => live && setRoles({ state: 'ok', items }))
      .catch((caught) => live && setRoles({ state: 'error', error: errorText(caught) }))
    return () => {
      live = false
    }
  }, [api, hasToken, pickedGuild, tokenRev])

  // Channels come from the saved server: rules post there.
  useEffect(() => {
    if (!hasToken || !savedGuild) {
      setChannels({ state: 'idle' })
      return
    }
    let live = true
    setChannels({ state: 'loading' })
    api<Channel[]>(`/api/discord/guilds/${encodeURIComponent(savedGuild)}/channels`)
      .then((items) => live && setChannels({ state: 'ok', items }))
      .catch((caught) => live && setChannels({ state: 'error', error: errorText(caught) }))
    return () => {
      live = false
    }
  }, [api, hasToken, savedGuild, tokenRev])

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
          <Notice tone="error">{linkify(error)}</Notice>
        ) : (
          <span role="status">
            <Spinner /> Loading…
          </span>
        )}
      </Block>
    )
  }

  const saved = toDraft(config)
  const dirty: Record<Page, boolean> = {
    bot:
      bot.application_id.trim() !== config.application_id ||
      bot.public_key.trim() !== config.public_key ||
      !!bot.bot_token.trim(),
    server: !same(serverBody(draft), serverBody(saved)),
    notifications: !same(rulesBody(draft), rulesBody(saved)),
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
  const rulesInvalid = draft.rules.some((r) => ruleProblem(r))
  const botReady =
    !!bot.application_id.trim() && !!bot.public_key.trim() && (hasToken || !!bot.bot_token.trim())

  const clear = () => {
    setError('')
    setNotice('')
  }

  /** Save one page's fields; other pages keep their unsaved edits. */
  const put = async (which: Page, body: Record<string, unknown>, done: string) => {
    setBusy(which)
    clear()
    try {
      const next = await api<DiscordConfig>('/api/discord', 'PUT', body)
      const fresh = toDraft(next)
      setConfig(next)
      setNotice(done)
      return { next, fresh }
    } catch (caught) {
      setError(errorText(caught))
      return null
    } finally {
      setBusy('')
    }
  }

  const saveBot = async () => {
    if (!botReady) return
    const first = !hasToken
    const result = await put(
      'bot',
      {
        application_id: bot.application_id.trim(),
        public_key: bot.public_key.trim(),
        ...(bot.bot_token.trim() ? { bot_token: bot.bot_token.trim() } : {}),
      },
      first ? 'Bot connected. Now pick a server.' : 'Bot settings saved',
    )
    if (!result) return
    setBot(toBot(result.next))
    if (result.next.has_token) {
      setTokenRev((n) => n + 1)
      void loadGuilds()
      if (first) setPage(result.next.guild_id ? 'notifications' : 'server')
    }
  }

  const saveServer = async () => {
    const result = await put('server', serverBody(draft), 'Server settings saved')
    if (!result) return
    const { fresh } = result
    setDraft((d) =>
      d
        ? {
            ...d,
            guild_id: fresh.guild_id,
            allowed_users: fresh.allowed_users,
            allowed_roles: fresh.allowed_roles,
            enabled: fresh.enabled,
          }
        : d,
    )
  }

  const saveRules = async () => {
    if (rulesInvalid) return
    const result = await put('notifications', rulesBody(draft), 'Notifications saved')
    if (!result) return
    setDraft((d) => (d ? { ...d, rules: result.fresh.rules } : d))
    setOpen(new Set())
  }

  const remove = async () => {
    clear()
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
    clear()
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
  if (pickedGuild && guilds.state === 'ok' && !guilds.items.some((g) => g.id === pickedGuild))
    guildOptions.unshift({
      value: pickedGuild,
      label: 'Server not found',
      description: `${pickedGuild} · the bot is not in it`,
    })
  const savedGuildName =
    guilds.state === 'ok' ? guilds.items.find((g) => g.id === savedGuild)?.name : undefined

  const nobodyCanAnswer = !draft.allowed_roles.length && !draft.allowed_users.length
  const answersOn = draft.rules.some(
    (r) => r.enabled && r.events.some((e) => e === 'permission.asked' || e === 'form.created'),
  )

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

  /** A page's footer: what's unsaved, Discard and Save. */
  const footer = (
    which: Page,
    onSave: () => void,
    opts: { label?: string; blocked?: string; onDiscard?: () => void } = {},
  ) => (
    <div className={'osb-dc-savebar' + (dirty[which] ? ' is-dirty' : '')}>
      <span className="osb-dc-savebar-text">
        {opts.blocked || (dirty[which] ? 'You have unsaved changes.' : 'All changes saved.')}
      </span>
      {dirty[which] && opts.onDiscard ? (
        <Btn variant="ghost" disabled={busy === which} onClick={opts.onDiscard}>
          Discard
        </Btn>
      ) : null}
      <Btn
        variant="primary"
        loading={busy === which}
        disabled={!dirty[which] || !!opts.blocked || !!busy}
        onClick={onSave}
      >
        {opts.label ?? 'Save'}
      </Btn>
    </div>
  )

  const botFields = (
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
          placeholder={hasToken ? 'Saved — leave empty to keep' : 'Bot → Reset Token, then paste'}
          value={bot.bot_token}
          onChange={(e) => setBot({ ...bot, bot_token: e.target.value })}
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
          Paste into Developer Portal → General Information → Interactions Endpoint URL, so buttons
          in Discord work.
        </small>
      </div>
      {error ? <Notice tone="error">{linkify(error)}</Notice> : null}
    </>
  )

  const hero = (
    <div className={'osb-dc-hero' + (config.enabled ? ' is-on' : '')}>
      <span className="osb-dc-mark" aria-hidden>
        <SiDiscord size={18} />
      </span>
      <span className="osb-dc-hero-text">
        <strong>Discord</strong>
        <small>
          {hasToken
            ? savedGuildName
              ? `Posting to ${savedGuildName}`
              : 'Bot connected'
            : 'Post notifications to channels and answer permissions and questions with buttons. No gateway connection needed.'}
        </small>
      </span>
      {hasToken ? (
        <span className="osb-dc-hero-tags">
          <Tag tone={config.enabled ? 'ok' : 'neutral'}>{config.enabled ? 'On' : 'Off'}</Tag>
          {config.last_status ? (
            <Tag tone={statusTone(config.last_status)}>Last: {config.last_status}</Tag>
          ) : null}
        </span>
      ) : null}
    </div>
  )

  /* ---------- not connected: only the connect page ---------- */
  if (!hasToken) {
    return (
      <div className="osb-dc">
        {hero}
        {notice ? <Notice tone="success">{notice}</Notice> : null}
        <Block
          title="Connect the bot"
          hint="Create an app at discord.com/developers, add a bot, then copy these from its pages. The token is stored encrypted and never shown again."
        >
          <div className="osb-dc-card">
            {botFields}
            <div className="osb-dc-actions">
              <Btn
                variant="primary"
                loading={busy === 'bot'}
                disabled={!botReady}
                onClick={() => void saveBot()}
              >
                Save and connect
              </Btn>
            </div>
          </div>
        </Block>
        {config.application_id || config.public_key ? (
          <div>
            <ConfirmButton
              label="Clear these settings"
              confirmLabel="Clear"
              onConfirm={() => void remove()}
            />
          </div>
        ) : null}
      </div>
    )
  }

  /* ---------- connected: Bot / Server / Notifications ---------- */
  return (
    <div className="osb-dc">
      {hero}

      <div className="osb-dc-seg" role="tablist" aria-label="Discord settings">
        {PAGES.map((p) => (
          <button
            key={p.id}
            type="button"
            role="tab"
            aria-selected={page === p.id}
            className={'osb-dc-seg-item' + (page === p.id ? ' is-active' : '')}
            onClick={() => {
              setPage(p.id)
              clear()
            }}
          >
            {p.label}
            {dirty[p.id] ? <span className="osb-dc-seg-dot" aria-label="unsaved changes" /> : null}
          </button>
        ))}
      </div>

      {notice ? <Notice tone="success">{notice}</Notice> : null}

      {page === 'bot' ? (
        <>
          <Block
            title="Bot"
            hint="Change these only if you reset the token or moved to another app."
          >
            <div className="osb-dc-card">
              {botFields}
              <div className="osb-dc-actions osb-dc-actions-start">
                {inviteLink('Add bot to a server')}
              </div>
            </div>
            {footer('bot', () => void saveBot(), {
              blocked: botReady ? '' : 'Fill in the Application ID and Public key.',
              onDiscard: () => setBot(toBot(config)),
            })}
          </Block>
          <Block title="Remove Discord" hint="Deletes the bot token, server and all notifications.">
            <div>
              <ConfirmButton
                label="Remove Discord"
                confirmLabel="Remove everything"
                onConfirm={() => void remove()}
              />
            </div>
          </Block>
        </>
      ) : null}

      {page === 'server' ? (
        <Block title="Server" hint="The server the bot posts in, and who may answer from Discord.">
          {error ? <Notice tone="error">{linkify(error)}</Notice> : null}
          <div className="osb-dc-card">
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
                      value={pickedGuild}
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

            {pickedGuild ? (
              <>
                <Check
                  className="osb-dc-check osb-dc-master"
                  checked={draft.enabled}
                  onChange={(c) => set({ enabled: c })}
                >
                  <span className="osb-dc-event">
                    Send notifications to Discord
                    <small>Turn off to pause every notification.</small>
                  </span>
                </Check>

                <fieldset className="osb-dc-set">
                  <legend>Who can answer from Discord</legend>
                  <div className="osb-dc-field">
                    <span>Roles</span>
                    <RolePicker
                      roles={roles}
                      guildId={pickedGuild}
                      value={draft.allowed_roles}
                      onChange={(allowed_roles) => set({ allowed_roles })}
                    />
                    {draft.allowed_roles.includes(pickedGuild) ? (
                      <small className="osb-dc-muted">Anyone in the server can answer.</small>
                    ) : null}
                  </div>
                  <div className="osb-dc-field">
                    <span>Users</span>
                    <IdChips
                      label="User ID"
                      value={draft.allowed_users}
                      onChange={(allowed_users) => set({ allowed_users })}
                    />
                    <small>
                      In Discord: Settings → Advanced → Developer Mode on, then right-click a user →
                      Copy User ID.
                    </small>
                  </div>
                </fieldset>
                {nobodyCanAnswer ? (
                  <Notice tone="warning">
                    Nobody can answer from Discord until you allow a role or user.
                  </Notice>
                ) : null}
              </>
            ) : null}
          </div>
          {footer('server', () => void saveServer(), {
            blocked: pickedGuild ? '' : 'Pick a server.',
            onDiscard: () => setDraft({ ...draft, ...serverBody(saved) }),
          })}
          {savedGuild && !dirty.server ? (
            <div className="osb-dc-actions">
              <Btn variant="outline" onClick={() => setPage('notifications')}>
                Set up notifications →
              </Btn>
            </div>
          ) : null}
        </Block>
      ) : null}

      {page === 'notifications' ? (
        !savedGuild ? (
          <Block title="Notifications">
            <div className="osb-dc-gate">
              <strong>Pick a server first</strong>
              <small>Notifications post to channels in the server you choose.</small>
              <div>
                <Btn variant="primary" onClick={() => setPage('server')}>
                  Go to Server
                </Btn>
              </div>
            </div>
          </Block>
        ) : (
          <Block
            title="Notifications"
            hint={`Each rule sends chosen events to one channel${savedGuildName ? ` in ${savedGuildName}` : ''}. Permission and question messages get buttons to answer.`}
          >
            {error ? <Notice tone="error">{linkify(error)}</Notice> : null}
            {!config.enabled ? (
              <Notice tone="warning">
                Sending is off. Turn on “Send notifications to Discord” on the Server page.
              </Notice>
            ) : null}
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
                yet. Allow a role or user on the Server page.
              </small>
            ) : null}
            {footer('notifications', () => void saveRules(), {
              blocked: rulesInvalid ? 'Finish the rules marked “Needs setup”.' : '',
              onDiscard: () => {
                setDraft({ ...draft, rules: saved.rules })
                setOpen(new Set())
              },
            })}
          </Block>
        )
      ) : null}
    </div>
  )
}
