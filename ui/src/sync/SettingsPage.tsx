import { useState, useEffect, type ReactNode } from 'react'
import { diffLines } from 'diff'
import { LuDownload, LuRefreshCw } from 'react-icons/lu'
import { Tabs } from '@chakra-ui/react'
import { Block, Btn, Check, ConfirmButton, Empty, Notice, Page, Spinner, ICON_SMALL } from '../ui'
import type {
  ManagerViewProps,
  Settings,
  SettingsFile,
  Credential,
  SyncApi,
  Profile,
  Client,
} from '../types'
import { ConfigEditor } from './ConfigEditor'
import { Skills } from './Skills'
import { Providers } from './Providers'
import { CONFIG_PATH, canonicalPath, strictObject, canonicalConfig } from './config'
import { syncErrorText } from '../format'
import { Select } from '../Select'
import { WebhooksSettings } from '../Webhooks'
import { DiscordSettings } from '../Discord'
import { AppearanceSettings } from '../Appearance'
import './sync.css'

export type Controls = {
  state: Settings
  clients: Client[]
  api: SyncApi
  run: (fn: () => Promise<void>) => void
  commit: (message: string, patch: Record<string, unknown>) => Promise<void>
}
const tabs = [
  'Overview',
  'Providers',
  'Plugins',
  'MCP servers',
  'Skills',
  'Logins',
  'Files',
  'Webhooks',
  'Discord',
  'Appearance',
] as const
type Tab = (typeof tabs)[number]
const when = (n: number | null) => (n ? new Date(n * 1000).toLocaleString() : 'Never')
export const fileBlob = (api: SyncApi, sha: string) => api<Blob>(`/api/sync/blobs/${sha}`)
export async function upload(api: SyncApi, path: string, body: Blob) {
  if (body.size > 1048576) throw Error('File exceeds 1 MiB')
  const file = await api<SettingsFile>('/api/sync/blobs', 'POST', body)
  return { ...file, path }
}
export const replaceFile = (files: SettingsFile[], file: SettingsFile) => [
  ...files.filter((f) => f.path !== file.path),
  file,
]
export const includePath = (profile: Profile, path: string) => ({
  ...profile,
  custom: Array.from(new Set([...profile.custom, canonicalPath(path)])),
})

export function SettingsPage({
  settings: state,
  clients,
  syncApi: api,
  onSettings,
  onRefresh,
  me,
}: ManagerViewProps) {
  // Webhooks and Discord are admin only.
  const shown = tabs.filter((t) => (t !== 'Webhooks' && t !== 'Discord') || !!me?.can.webhooks)
  const [tab, setTab] = useState<Tab>('Overview')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  if (!state)
    return (
      <Page title="Settings">
        <Spinner />
      </Page>
    )
  const run = (fn: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    void fn()
      .catch((e) => setError(e instanceof Error ? e.message : 'Sync failed'))
      .finally(() => setBusy(false))
  }
  const saved = (s: Settings) => {
    onSettings(s)
    setNotice('Settings saved. Check Machines on Overview for sync results.')
  }
  const props: Controls = {
    state,
    clients,
    api,
    run,
    commit: async (_message, patch) => {
      saved(
        await api<Settings>('/api/sync/commit', 'POST', {
          base_revision: state.revision,
          profile: state.profile,
          files: state.files.map(({ path, sha256 }) => ({ path, sha256 })),
          ...patch,
        }),
      )
    },
  }
  return (
    <Page
      title="Settings"
      hint={
        state.revision
          ? `Last saved ${when(state.created_at)}`
          : 'Choose what to sync, then pull from a machine or add settings here.'
      }
    >
      <div className="sync">
        <Tabs.Root
          variant="plain"
          lazyMount
          unmountOnExit
          value={tab}
          onValueChange={(e) => {
            if (e.value) {
              setTab(e.value as Tab)
              setError('')
              setNotice('')
            }
          }}
        >
          <div className="sync-tabs">
            <Tabs.List aria-label="Settings sections">
              {shown.map((t) => (
                <Tabs.Trigger key={t} value={t} disabled={busy}>
                  {t}
                </Tabs.Trigger>
              ))}
            </Tabs.List>
            <Btn disabled={busy} icon={<LuRefreshCw {...ICON_SMALL} />} onClick={onRefresh}>
              Refresh
            </Btn>
          </div>
          {busy && (
            <span role="status">
              <Spinner /> Working…
            </span>
          )}
          {error && <Notice tone="error">{error}</Notice>}
          {notice && <Notice tone="success">{notice}</Notice>}
          <fieldset disabled={busy} key={state.revision}>
            <Tabs.Content value="Overview">
              <Overview {...props} />
            </Tabs.Content>
            <Tabs.Content value="Providers">
              <Providers {...props} />
            </Tabs.Content>
            <Tabs.Content value="Plugins">
              <ConfigEditor {...props} mcp={false} />
            </Tabs.Content>
            <Tabs.Content value="MCP servers">
              <ConfigEditor {...props} mcp={true} />
            </Tabs.Content>
            <Tabs.Content value="Skills">
              <Skills {...props} />
            </Tabs.Content>
            <Tabs.Content value="Logins">
              <Logins {...props} />
            </Tabs.Content>
            <Tabs.Content value="Files">
              <Files {...props} />
            </Tabs.Content>
            {me?.can.webhooks ? (
              <Tabs.Content value="Webhooks">
                <WebhooksSettings api={api} clients={clients} />
              </Tabs.Content>
            ) : null}
            {me?.can.webhooks ? (
              <Tabs.Content value="Discord">
                <DiscordSettings api={api} clients={clients} />
              </Tabs.Content>
            ) : null}
            <Tabs.Content value="Appearance">
              <AppearanceSettings />
            </Tabs.Content>
          </fieldset>
        </Tabs.Root>
      </div>
    </Page>
  )
}

function Diff({
  api,
  before,
  after,
  binary,
}: {
  api: SyncApi
  before?: string | null
  after?: string | null
  binary?: boolean
}) {
  const [view, setView] = useState<ReactNode>('Loading comparison…')
  useEffect(() => {
    let live = true
    async function show() {
      if (binary) return `Binary change: ${before || 'missing'} → ${after || 'removed'}`
      const [a, b] = await Promise.all(
        [before, after].map(async (hash) => (hash ? (await fileBlob(api, hash)).text() : '')),
      )
      const chunks = diffLines(a, b, { timeout: 400, maxEditLength: 5000 })
      if (!chunks || a.length + b.length > 350000)
        return (
          <>
            <strong>Before</strong>
            <pre>{a}</pre>
            <strong>After</strong>
            <pre>{b}</pre>
          </>
        )
      return (
        <pre>
          {chunks.map((c, i) => (
            <span key={i} className={c.added ? 'add' : c.removed ? 'del' : ''}>
              {c.value
                .split(/(?<=\n)/)
                .map((line) => (c.added ? '+ ' : c.removed ? '- ' : '  ') + line)
                .join('')}
            </span>
          ))}
        </pre>
      )
    }
    show()
      .then((v) => {
        if (live) setView(v)
      })
      .catch(() => {
        if (live) setView('Could not load this comparison.')
      })
    return () => {
      live = false
    }
  }, [api, before, after, binary])
  return <div className="comparison">{view}</div>
}

function Overview(props: Controls) {
  const { state, run, commit } = props
  const [profile, setProfile] = useState(state.profile)
  const [pattern, setPattern] = useState('')
  return (
    <>
      <Block
        title="Synced paths"
        hint="Relative to ~/.config/opencode. Turning a group off leaves its files on machines."
      >
        <div className="groups">
          {state.groups.map((g) => (
            <Check
              key={g.id}
              checked={profile.defaults.includes(g.id)}
              onChange={(c) =>
                setProfile({
                  ...profile,
                  defaults: c
                    ? [...profile.defaults, g.id]
                    : profile.defaults.filter((id) => id !== g.id),
                })
              }
            >
              <span>
                {g.label}
                <small>{g.patterns.join(', ')}</small>
              </span>
            </Check>
          ))}
        </div>
        {profile.custom.map((p) => (
          <div className="row" key={p}>
            <code>{p}</code>
            <Btn
              size="xs"
              onClick={() =>
                setProfile({ ...profile, custom: profile.custom.filter((v) => v !== p) })
              }
            >
              Remove
            </Btn>
          </div>
        ))}
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (pattern.trim()) {
              setProfile(includePath(profile, pattern.trim()))
              setPattern('')
            }
          }}
        >
          <input
            aria-label="Custom path or pattern"
            placeholder="oh-my-opencode-slim.jsonc"
            value={pattern}
            onChange={(e) => setPattern(e.target.value)}
          />
          <Btn type="submit" variant="outline">
            Add path
          </Btn>
        </form>
        <div className="row">
          <Btn
            variant="primary"
            onClick={() => run(() => commit('Update synced paths', { profile }))}
          >
            Save profile
          </Btn>
        </div>
      </Block>
      <Pull key={JSON.stringify(profile)} {...props} profile={profile} />
      <Machines {...props} />
    </>
  )
}

type Preview = {
  pull_id: string
  client_name: string
  files: (SettingsFile & { status: string })[]
  skipped: { path: string; reason: string }[]
  logins: (Credential & { status: string })[]
  logins_error: string | null
}
function Pull({
  state,
  clients,
  api,
  commit,
  run,
  profile,
  auth = false,
}: Controls & { profile: Profile; auth?: boolean }) {
  const eligible = clients.filter((c) => c.online && c.sync && (!auth || c.sync_auth))
  const [source, setSource] = useState('')
  const [preview, setPreview] = useState<Preview>()
  const [selected, setSelected] = useState<string[]>([])
  const [compare, setCompare] = useState('')
  const id = source || eligible[0]?.id
  function toggle(key: string) {
    setSelected(selected.includes(key) ? selected.filter((s) => s !== key) : [...selected, key])
  }
  async function pull() {
    const p = await api<Preview>('/api/sync/pull', 'POST', {
      client_id: id,
      profile,
      logins_only: auth,
      include_logins: auth,
    })
    setPreview(p)
    setSelected(
      auth
        ? p.logins.filter((l) => l.status !== 'unchanged').map((l) => l.id)
        : p.files.filter((f) => ['added', 'modified'].includes(f.status)).map((f) => f.path),
    )
  }
  async function save() {
    if (!preview) return
    const files = state.files
      .filter((f) => !selected.includes(f.path))
      .concat(preview.files.filter((f) => selected.includes(f.path) && f.status !== 'removed'))
    const message = auth
      ? `Import logins from ${preview.client_name}`
      : `Import files from ${preview.client_name}`
    await commit(message, {
      pull_id: preview.pull_id,
      ...(auth ? { logins: { import: selected } } : { files, profile }),
    })
  }
  return (
    <Block
      title={auth ? 'Import logins' : 'Pull files'}
      hint={
        auth
          ? 'Select a trusted source. Importing pushes the selected logins to every auth-enabled machine and sandbox.'
          : 'Review changes before syncing. Missing files are not removed unless selected.'
      }
    >
      {eligible.length ? (
        <div className="row sync-pull-row">
          <Select
            label="Source machine"
            value={id}
            options={eligible.map((c) => ({ value: c.id, label: `${c.name} · ${c.location}` }))}
            onChange={(v) => {
              setSource(v)
              setPreview(undefined)
            }}
          />
          <Btn icon={<LuDownload {...ICON_SMALL} />} variant="outline" onClick={() => run(pull)}>
            Preview
          </Btn>
        </div>
      ) : (
        <Empty>
          Connect a machine with --sync enabled{auth ? ' and login sharing allowed' : ''}.
        </Empty>
      )}
      {preview && (
        <>
          {preview.logins_error && <Notice tone="warning">{preview.logins_error}</Notice>}
          {preview.skipped.map((f) => (
            <small key={f.path}>
              {f.path}: {f.reason}
            </small>
          ))}
          {preview.files.map((f) => (
            <div key={f.path}>
              <div className="row">
                <Check
                  disabled={f.status === 'unchanged'}
                  checked={selected.includes(f.path)}
                  onChange={() => toggle(f.path)}
                >
                  {f.path} · {f.status}
                </Check>
                {f.status !== 'unchanged' && (
                  <Btn size="xs" onClick={() => setCompare(compare === f.path ? '' : f.path)}>
                    Diff
                  </Btn>
                )}
              </div>
              {compare === f.path && (
                <Diff
                  api={api}
                  before={state.files.find((x) => x.path === f.path)?.sha256}
                  after={f.status === 'removed' ? null : f.sha256}
                  binary={f.binary}
                />
              )}
            </div>
          ))}
          {preview.logins.map((l) => (
            <Check
              key={l.id}
              checked={selected.includes(l.id)}
              disabled={l.status === 'unchanged'}
              onChange={() => toggle(l.id)}
            >
              {l.integration_name || l.integration_id} · {l.label} · {l.kind} · {l.status}
            </Check>
          ))}
          {!preview.files.length && !preview.logins.length && (
            <Empty>No matching items found.</Empty>
          )}
          <div className="row">
            <Btn variant="primary" disabled={!selected.length} onClick={() => run(save)}>
              Import {selected.length} & push
            </Btn>
            <Btn onClick={() => setPreview(undefined)}>Cancel</Btn>
          </div>
        </>
      )}
    </Block>
  )
}

function Machines({ state, clients, api, run, commit }: Controls) {
  const [review, setReview] = useState<{ client: string; file: SettingsFile }>()
  return (
    <Block title="Machines" hint="Conflicting files stay untouched until you review them.">
      {!clients.length && <Empty>No machines enrolled.</Empty>}
      {clients.map((c) => (
        <div key={c.id} className="entry">
          <div className="row">
            <span>
              <strong>{c.name}</strong> · {c.online ? (c.sync ? 'Sync on' : 'Sync off') : 'Offline'}{' '}
              · {c.plugin_version || 'Unknown version'}
              {c.compression ? ` · ${c.compression}` : ''}
              {c.sync_auth ? ' · Logins enabled' : ''}
              <small>
                {c.location} ·{' '}
                {c.applied_revision === state.revision ? 'Up to date' : 'Not up to date'} ·{' '}
                {when(c.synced_at)}
              </small>
            </span>
            <Btn
              size="xs"
              variant="outline"
              disabled={!c.sync}
              onClick={() => run(() => api(`/api/clients/${c.id}/sync`, 'POST'))}
            >
              Sync now
            </Btn>
          </div>
          {c.sync_error && <Notice tone="error">{syncErrorText(c.sync_error)}</Notice>}
          {c.conflicts.map((f) => {
            const remote =
              state.files.find((v) => v.path === canonicalPath(f.path)) ??
              state.skills
                .flatMap((s) => s.files.map((v) => ({ ...v, path: `skills/${s.id}/${v.path}` })))
                .find((v) => v.path === f.path)
            const configConflicts = c.conflicts.filter((f) => canonicalPath(f.path) === CONFIG_PATH)
            const dualConfig = canonicalPath(f.path) === CONFIG_PATH && configConflicts.length > 1
            const local =
              review?.client === c.id && review.file.path === f.path ? review.file : null
            return (
              <div key={f.path}>
                <div className="row">
                  <strong>{f.path} · Conflict</strong>
                  <Btn
                    disabled={!c.sync}
                    onClick={() =>
                      run(async () => {
                        const file = await api<SettingsFile>(
                          `/api/sync/clients/${c.id}/read`,
                          'POST',
                          { path: f.path },
                        )
                        if (file.sha256 !== f.sha256)
                          throw Error('File changed again. Sync now and review the new copy.')
                        setReview({ client: c.id, file })
                      })
                    }
                  >
                    Review diff
                  </Btn>
                </div>
                {local && (
                  <>
                    <small>Machine → manager</small>
                    <Diff
                      api={api}
                      before={local.sha256}
                      after={remote?.sha256}
                      binary={local.binary || remote?.binary}
                    />
                    {dualConfig && (
                      <Notice tone="warning">
                        Both local config files exist. Replace both with the manager copy, or pull
                        files to import their combined settings first.
                      </Notice>
                    )}
                    <div className="row">
                      <ConfirmButton
                        label={remote ? 'Use manager copy' : 'Remove on machine'}
                        confirmLabel={
                          dualConfig ? 'Replace both config files' : 'Confirm overwrite'
                        }
                        onConfirm={() =>
                          run(async () => {
                            await api(`/api/clients/${c.id}/sync`, 'POST', {
                              force: dualConfig ? configConflicts : [local],
                              base_revision: state.revision,
                            })
                            setReview(undefined)
                          })
                        }
                      />
                      {!dualConfig &&
                        !state.skills.some((s) => f.path.startsWith(`skills/${s.id}/`)) && (
                          <ConfirmButton
                            label="Keep machine copy"
                            confirmLabel="Push to all"
                            tone="primary"
                            onConfirm={() =>
                              run(async () => {
                                const path = canonicalPath(local.path)
                                const file =
                                  path === CONFIG_PATH
                                    ? await upload(
                                        api,
                                        path,
                                        new Blob([
                                          canonicalConfig(
                                            await (await fileBlob(api, local.sha256)).text(),
                                          ),
                                        ]),
                                      )
                                    : local
                                await commit(`Keep ${c.name} copy of ${f.path}`, {
                                  files: replaceFile(state.files, file),
                                  profile: remote
                                    ? state.profile
                                    : includePath(state.profile, path),
                                })
                              })
                            }
                          />
                        )}
                      <Btn onClick={() => setReview(undefined)}>Cancel</Btn>
                    </div>
                  </>
                )}
              </div>
            )
          })}
        </div>
      ))}
    </Block>
  )
}

function Logins(props: Controls) {
  const { state, run, commit } = props
  const [provider, setProvider] = useState(''),
    [key, setKey] = useState('')
  return (
    <>
      <Notice tone="warning">
        Sharing OAuth refresh tokens can sign other machines out. Remote MCP logins require the same
        server name and URL. Sign in with /mcps on one machine first.
      </Notice>
      <Pull {...props} auth profile={state.profile} />
      <Block
        title="Provider and MCP accounts"
        hint="Removing an account stops sharing it. Existing local accounts are preserved."
      >
        {state.logins.map((l) => (
          <div key={l.id} className="row">
            <span>
              <strong>{l.integration_name || l.integration_id}</strong> · {l.label} · {l.kind}
              {l.active ? ' · Active' : ''}
              <small>
                {l.source} · {when(l.updated_at)}
              </small>
            </span>
            <ConfirmButton
              label="Remove"
              confirmLabel="Stop sharing"
              onConfirm={() =>
                run(() =>
                  commit(`Remove ${l.integration_id} login`, { logins: { remove: [l.id] } }),
                )
              }
            />
          </div>
        ))}
        {!state.logins.length && <Empty>No logins shared.</Empty>}
        <form
          onSubmit={(e) => {
            e.preventDefault()
            run(() =>
              commit(`Set ${provider} API key`, {
                logins: { keys: [{ integration_id: provider.trim(), key }] },
              }),
            )
          }}
        >
          <input
            required
            placeholder="Provider ID"
            aria-label="Provider ID"
            value={provider}
            onChange={(e) => setProvider(e.target.value)}
          />
          <input
            required
            type="password"
            autoComplete="new-password"
            placeholder="API key"
            aria-label="API key"
            value={key}
            onChange={(e) => setKey(e.target.value)}
          />
          <Btn type="submit" variant="primary">
            Save & push
          </Btn>
        </form>
      </Block>
    </>
  )
}

function Files({ state, api, run, commit }: Controls) {
  const [path, setPath] = useState(''),
    [body, setBody] = useState('')
  const [binary, setBinary] = useState<File>()
  async function save() {
    const target = canonicalPath(path.trim())
    let content: Blob = binary ?? new Blob([body])
    if (target === CONFIG_PATH) {
      const text = await content.text()
      // Import a legacy JSONC file, but require strict JSON when editing the canonical path.
      content = new Blob([
        path.trim() === CONFIG_PATH
          ? JSON.stringify(strictObject(text), null, 2) + '\n'
          : canonicalConfig(text),
      ])
    }
    const file = await upload(api, target, content)
    await commit(`Update ${path}`, {
      files: replaceFile(state.files, file),
      profile: state.files.some((f) => f.path === target)
        ? state.profile
        : includePath(state.profile, target),
    })
  }
  return (
    <>
      <Block
        title="Managed files"
        hint="Removing a tracked file also removes unchanged copies on syncing machines."
      >
        {state.files.map((f) => (
          <div className="row" key={f.path}>
            <span>
              {f.path}
              <small>
                {f.size} bytes · {f.binary ? 'Binary' : 'Text'}
              </small>
            </span>
            <Btn
              onClick={() =>
                run(async () => {
                  const blob = await fileBlob(api, f.sha256)
                  setBody(f.binary ? '' : await blob.text())
                  setBinary(f.binary ? new File([blob], f.path) : undefined)
                  setPath(f.path)
                })
              }
            >
              {f.binary ? 'Replace' : 'Edit'}
            </Btn>
            <ConfirmButton
              label="Remove"
              confirmLabel="Remove & push"
              onConfirm={() =>
                run(() => commit(`Remove ${f.path}`, { files: state.files.filter((x) => x !== f) }))
              }
            />
          </div>
        ))}
        {!state.files.length && <Empty>No managed files yet.</Empty>}
      </Block>
      <Block
        title="Add or edit a file"
        hint="New paths are added to sync. Use strict JSON for opencode.json; uploaded opencode.jsonc is converted. Other files are unchanged."
      >
        <input
          placeholder="Relative path"
          aria-label="Relative path"
          value={path}
          onChange={(e) => setPath(e.target.value)}
        />
        <input
          type="file"
          aria-label="Upload a file"
          onChange={(e) => {
            const f = e.target.files?.[0]
            setBinary(f)
            if (f && !path) setPath(f.name)
          }}
        />
        {binary ? (
          <div className="row">
            {binary.name} · {binary.size} bytes
            <Btn onClick={() => setBinary(undefined)}>Use text</Btn>
          </div>
        ) : (
          <textarea
            aria-label="File content"
            rows={12}
            value={body}
            spellCheck={false}
            onChange={(e) => setBody(e.target.value)}
          />
        )}
        <div className="row">
          <Btn variant="primary" disabled={!path} onClick={() => run(save)}>
            Save & push
          </Btn>
        </div>
      </Block>
    </>
  )
}
