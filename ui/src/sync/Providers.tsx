import { useEffect, useState } from 'react'
import { LuRefreshCw, LuPlus } from 'react-icons/lu'
import { Field, Input, NativeSelect } from '@chakra-ui/react'
import { Block, Btn, ConfirmButton, Empty, Notice, Spinner, ICON_SMALL } from '../ui'
import type { CatalogModel } from '../types'
import { CONFIG_PATH, isObject, strictObject } from './config'
import { fileBlob, replaceFile, upload, type Controls } from './SettingsPage'

const PACKAGE = '@opencode/ai/providers/openai-compatible'
const formats = ['openai', 'openrouter', 'litellm'] as const
type Format = (typeof formats)[number]
type Provider = Record<string, unknown>
const record = (value: unknown) => (isObject(value) ? value : {})
const string = (value: unknown) => (typeof value === 'string' ? value : '')
const json = (value: unknown) => JSON.stringify(value ?? {}, null, 2)
const blank = {
  id: '',
  name: '',
  custom: true,
  baseURL: '',
  discovery: true,
  format: 'openai' as Format,
  headers: '{}',
  models: '{}',
  key: '',
}

export function Providers({ state, clients, api, run, commit }: Controls) {
  const file = state.files.find((f) => f.path === CONFIG_PATH)
  const [config, setConfig] = useState<Record<string, unknown>>()
  const [error, setError] = useState('')
  const [draft, setDraft] = useState(blank)
  const [editing, setEditing] = useState('')
  const [showForm, setShowForm] = useState(false)
  const [advanced, setAdvanced] = useState(false)
  const [machine, setMachine] = useState('')
  const [catalog, setCatalog] = useState<{ machine: string; models: CatalogModel[] }>()
  const [filter, setFilter] = useState('')
  const [search, setSearch] = useState('')
  const online = clients.filter((c) => c.online)
  const selected = online.find((c) => c.id === machine) ?? online[0]
  const providers = record(config?.providers)
  const original = editing ? record(providers[editing]) : {}
  const shared = (id: string) => state.logins.some((l) => l.integration_id === id)
  const update = <K extends keyof typeof blank>(key: K, value: (typeof blank)[K]) =>
    setDraft((d) => ({ ...d, [key]: value }))

  useEffect(() => {
    let live = true
    setConfig(undefined)
    setError('')
    const load = async () => {
      const value = file
        ? strictObject(await (await fileBlob(api, file.sha256)).text())
        : { $schema: 'https://opencode.ai/config.json' }
      if (
        value.providers !== undefined &&
        (!isObject(value.providers) || Object.values(value.providers).some((p) => !isObject(p)))
      )
        throw Error('Fix the providers object in Files before continuing.')
      if (live) setConfig(value)
    }
    load().catch((e) => {
      if (live) setError(e.message)
    })
    return () => {
      live = false
    }
  }, [file, api])

  function open(id = '') {
    const p = record(providers[id])
    const d = record(p.discovery)
    setEditing(id)
    setDraft(
      id
        ? {
            id,
            name: string(p.name),
            custom: !!p.package,
            baseURL: string(record(p.settings).baseURL),
            discovery: isObject(p.discovery),
            format: formats.find((f) => f === d.format) ?? 'openai',
            headers: json(p.headers),
            models: json(p.models),
            key: '',
          }
        : blank,
    )
    setAdvanced(false)
    setShowForm(true)
  }

  async function saveConfig(
    next: Record<string, unknown>,
    key?: { integration_id: string; key: string },
  ) {
    if (!config) throw Error('Configuration not loaded.')
    const file = await upload(
      api,
      CONFIG_PATH,
      new Blob([JSON.stringify({ ...config, providers: next }, null, 2) + '\n']),
    )
    const profile = state.profile.defaults.includes('config')
      ? state.profile
      : {
          ...state.profile,
          defaults: [...state.profile.defaults, 'config'],
        }
    await commit('Update providers', {
      files: replaceFile(state.files, file),
      profile,
      ...(key ? { logins: { keys: [key] } } : {}),
    })
  }

  async function save() {
    const id = draft.id.trim()
    if (
      !/^[a-zA-Z0-9_-]{1,128}$/.test(id) ||
      ['__proto__', 'constructor', 'prototype'].includes(id) ||
      (!editing && Object.hasOwn(providers, id))
    )
      throw Error('Use a unique provider ID with letters, digits, _ or -.')
    if (draft.baseURL.trim()) {
      let url: URL
      try {
        url = new URL(draft.baseURL.trim())
      } catch {
        throw Error('Enter a valid HTTP(S) base URL.')
      }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
        throw Error('Use an HTTP(S) URL without embedded credentials.')
    } else if ((draft.custom && !editing) || (draft.discovery && !editing)) {
      throw Error('Enter the gateway base URL.')
    }
    const next: Provider = { ...original }
    if (draft.name.trim()) next.name = draft.name.trim()
    else delete next.name
    if (!editing && draft.custom) next.package = PACKAGE
    const settings = { ...record(original.settings) }
    if (draft.baseURL.trim()) settings.baseURL = draft.baseURL.trim()
    else delete settings.baseURL
    if (Object.keys(settings).length || original.settings) next.settings = settings
    if (draft.discovery) next.discovery = { ...record(original.discovery), format: draft.format }
    else delete next.discovery
    const headers = strictObject(draft.headers)
    if (Object.values(headers).some((v) => typeof v !== 'string'))
      throw Error('Headers must contain string values.')
    const models = strictObject(draft.models)
    if (Object.keys(headers).length || original.headers) next.headers = headers
    if (Object.keys(models).length || original.models) next.models = models
    if (draft.key && next.identity)
      throw Error(
        'This provider uses a configured identity. Sign in on a machine and import its login instead.',
      )
    await saveConfig(
      { ...providers, [id]: next },
      draft.key ? { integration_id: id, key: draft.key } : undefined,
    )
    setDraft(blank)
    setShowForm(false)
  }

  async function inspect() {
    if (!selected) return
    const { result } = await api<{ result: { models: CatalogModel[] } }>(
      `/api/clients/${selected.id}/rpc`,
      'POST',
      { method: 'catalog.get', params: {} },
    )
    setCatalog({ machine: selected.id, models: result.models })
  }
  const listed = catalog?.machine === selected?.id ? catalog?.models : undefined
  const visible = listed?.filter(
    (m) =>
      (!filter || m.providerID === filter) &&
      `${m.name} ${m.id}`.toLowerCase().includes(search.toLowerCase()),
  )
  const modelProviders = Array.from(new Set(listed?.map((m) => m.providerID))).sort()

  return (
    <>
      <Block
        title="Providers"
        hint="Shared settings in opencode.json. Configure an endpoint for a built-in provider or add your own gateway."
      >
        {error && <Notice tone="error">{error}</Notice>}
        {!config && !error && <Spinner />}
        {config && (
          <>
            {!Object.keys(providers).length && (
              <Empty>No provider overrides yet. Built-in providers still work as usual.</Empty>
            )}
            {Object.entries(providers).map(([id, value]) => {
              const p = record(value)
              const discovery = record(p.discovery)
              return (
                <div className="provider-entry" key={id}>
                  <div className="row">
                    <span>
                      <strong>{string(p.name) || id}</strong>
                      <small>
                        {id} · {p.package ? 'Custom' : 'Built-in override'}
                      </small>
                    </span>
                    {isObject(p.discovery) && (
                      <span className="provider-badge">Auto-discovery</span>
                    )}
                    <Btn onClick={() => open(id)}>Edit</Btn>
                    <ConfirmButton
                      label="Remove"
                      confirmLabel="Remove settings"
                      onConfirm={() =>
                        run(async () => {
                          const next = { ...providers }
                          delete next[id]
                          await saveConfig(next)
                        })
                      }
                    />
                  </div>
                  <small>
                    {string(record(p.settings).baseURL) || 'Default endpoint'}
                    {discovery.format ? ` · ${discovery.format}` : ''}
                  </small>
                  <small>
                    {shared(id) ? 'Login shared' : 'No shared login'} ·{' '}
                    {Object.keys(record(p.models)).length} configured model overrides
                  </small>
                </div>
              )
            })}
            <div className="row">
              <Btn variant="primary" icon={<LuPlus {...ICON_SMALL} />} onClick={() => open()}>
                Add provider
              </Btn>
            </div>
          </>
        )}
      </Block>
      {showForm && config && (
        <Block title={editing ? `Edit ${editing}` : 'Add provider'}>
          <form
            className="provider-form"
            onSubmit={(e) => {
              e.preventDefault()
              run(save)
            }}
          >
            {!editing && (
              <Field.Root>
                <Field.Label>Provider type</Field.Label>
                <NativeSelect.Root size="sm">
                  <NativeSelect.Field
                    value={draft.custom ? 'custom' : 'builtin'}
                    onChange={(e) =>
                      setDraft((d) => ({
                        ...d,
                        custom: e.target.value === 'custom',
                        discovery: e.target.value === 'custom',
                      }))
                    }
                  >
                    <option value="custom">Custom OpenAI-compatible gateway</option>
                    <option value="builtin">Built-in provider override</option>
                  </NativeSelect.Field>
                  <NativeSelect.Indicator />
                </NativeSelect.Root>
              </Field.Root>
            )}
            <Field.Root required>
              <Field.Label>Provider ID</Field.Label>
              <Input
                disabled={!!editing}
                value={draft.id}
                placeholder={draft.custom ? 'company-gateway' : 'openai'}
                onChange={(e) => update('id', e.target.value)}
              />
            </Field.Root>
            <Field.Root>
              <Field.Label>Display name (optional)</Field.Label>
              <Input
                value={draft.name}
                placeholder="Company gateway"
                onChange={(e) => update('name', e.target.value)}
              />
            </Field.Root>
            <Field.Root>
              <Field.Label>Base URL</Field.Label>
              <Input
                value={draft.baseURL}
                placeholder="https://gateway.example.com/v1"
                onChange={(e) => update('baseURL', e.target.value)}
              />
              <Field.HelperText>Enter the API base, not the model list URL.</Field.HelperText>
            </Field.Root>
            <label className="provider-toggle">
              <input
                type="checkbox"
                checked={draft.discovery}
                onChange={(e) => update('discovery', e.target.checked)}
              />
              <span>
                <strong>Discover models automatically</strong>
                <small>
                  OpenCode fetches model lists on each machine and refreshes them every 10 minutes.
                </small>
              </span>
            </label>
            {draft.discovery && (
              <Field.Root>
                <Field.Label>Model list format</Field.Label>
                <NativeSelect.Root size="sm">
                  <NativeSelect.Field
                    value={draft.format}
                    onChange={(e) => update('format', e.target.value as Format)}
                  >
                    <option value="openai">OpenAI · /models</option>
                    <option value="openrouter">OpenRouter · /models with metadata</option>
                    <option value="litellm">LiteLLM · /model/info</option>
                  </NativeSelect.Field>
                  <NativeSelect.Indicator />
                </NativeSelect.Root>
              </Field.Root>
            )}
            {original.identity ? (
              <Notice tone="info">
                This provider uses an identity. Sign in on a machine and import the login under
                Logins.
              </Notice>
            ) : (
              <Field.Root>
                <Field.Label>API key (optional)</Field.Label>
                <Input
                  type="password"
                  autoComplete="new-password"
                  value={draft.key}
                  onChange={(e) => update('key', e.target.value)}
                  placeholder={
                    shared(draft.id)
                      ? 'Shared key saved — leave unchanged'
                      : 'Leave blank to use a local login'
                  }
                />
                <Field.HelperText>
                  New keys are encrypted separately from config and shared only with auth-enabled
                  machines. Saved keys are never shown.
                </Field.HelperText>
              </Field.Root>
            )}
            <details open={advanced} onToggle={(e) => setAdvanced(e.currentTarget.open)}>
              <summary>Advanced settings</summary>
              <div className="provider-form">
                <label>
                  Headers (JSON)
                  <textarea
                    rows={4}
                    spellCheck={false}
                    value={draft.headers}
                    onChange={(e) => update('headers', e.target.value)}
                  />
                </label>
                <small>For secret headers, use {'{env:NAME}'} rather than a literal key.</small>
                <label>
                  Model overrides (JSON)
                  <textarea
                    rows={6}
                    spellCheck={false}
                    value={draft.models}
                    onChange={(e) => update('models', e.target.value)}
                  />
                </label>
                <small>
                  Key each model by ID. These entries take precedence over automatically discovered
                  metadata.
                </small>
              </div>
            </details>
            <div className="row">
              <Btn type="submit" variant="primary">
                Save & push
              </Btn>
              <Btn
                onClick={() => {
                  setDraft(blank)
                  setShowForm(false)
                }}
              >
                Cancel
              </Btn>
            </div>
          </form>
        </Block>
      )}
      <Block
        title="Models on machines"
        hint="Read the models OpenCode currently offers. This does not contact your gateway from the browser."
      >
        {online.length ? (
          <>
            <div className="row">
              <NativeSelect.Root size="sm" width="auto" flex="1 1 220px">
                <NativeSelect.Field
                  aria-label="Machine"
                  value={selected?.id ?? ''}
                  onChange={(e) => {
                    setMachine(e.target.value)
                    setCatalog(undefined)
                    setFilter('')
                    setSearch('')
                  }}
                >
                  {online.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} · {c.location}
                    </option>
                  ))}
                </NativeSelect.Field>
                <NativeSelect.Indicator />
              </NativeSelect.Root>
              <Btn
                variant="outline"
                icon={<LuRefreshCw {...ICON_SMALL} />}
                onClick={() => run(inspect)}
              >
                {listed ? 'Refresh models' : 'Check models'}
              </Btn>
            </div>
            {listed && (
              <>
                <div className="row">
                  <NativeSelect.Root size="sm" width="auto" flex="0 1 200px">
                    <NativeSelect.Field
                      aria-label="Filter by provider"
                      value={filter}
                      onChange={(e) => setFilter(e.target.value)}
                    >
                      <option value="">All providers</option>
                      {modelProviders.map((id) => (
                        <option key={id}>{id}</option>
                      ))}
                    </NativeSelect.Field>
                    <NativeSelect.Indicator />
                  </NativeSelect.Root>
                  <input
                    aria-label="Search models"
                    placeholder="Search models"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                </div>
                <small>
                  {visible?.length ?? 0} matching models of {listed.length}
                </small>
                <div className="provider-models">
                  {visible?.length ? (
                    visible.map((m) => (
                      <div key={`${m.providerID}/${m.id}`}>
                        <strong>{m.name || m.id}</strong>
                        <small>
                          {m.providerID}/{m.id}
                        </small>
                      </div>
                    ))
                  ) : (
                    <Empty>
                      No matching models. Sync the settings and login, then check again.
                    </Empty>
                  )}
                </div>
              </>
            )}
          </>
        ) : (
          <Empty>Connect an OpenCode machine to check its model list.</Empty>
        )}
      </Block>
    </>
  )
}
