import { useCallback, useEffect, useState } from 'react'
import { LuPlus, LuSend, LuWebhook } from 'react-icons/lu'
import type { Client, SyncApi } from './types'
import { Block, Btn, Check, ConfirmButton, Empty, ICON_SMALL, Notice, Spinner, Tag } from './ui'

type Webhook = {
  id: string
  url: string
  events: string[]
  clients: string[]
  enabled: boolean
  last_status: string | null
}

type Draft = {
  id: string
  url: string
  /** Empty when editing means "keep the saved secret". */
  secret: string
  events: string[]
  clients: string[]
  enabled: boolean
}

const EVENTS: { id: string; label: string }[] = [
  { id: 'session.done', label: 'All work finished (with subagents)' },
  { id: 'subagents.done', label: 'All subagents finished' },
  { id: 'session.idle_subagents_running', label: 'Reply done, subagents still running' },
  { id: 'session.idle', label: 'Reply finished' },
  { id: 'session.failed', label: 'Run failed' },
  { id: 'session.interrupted', label: 'Run stopped' },
  { id: 'session.busy', label: 'Run started' },
  { id: 'permission.asked', label: 'Permission requested' },
  { id: 'form.created', label: 'Question asked' },
]

const errorText = (caught: unknown) => (caught instanceof Error ? caught.message : 'Request failed')

function randomSecret() {
  const bytes = new Uint8Array(24)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

function statusTone(status: string | null): 'ok' | 'bad' | 'neutral' {
  if (!status) return 'neutral'
  return /^HTTP 2\d\d$/.test(status) ? 'ok' : 'bad'
}

export function WebhooksSettings({ api, clients }: { api: SyncApi; clients: Client[] }) {
  const [hooks, setHooks] = useState<Webhook[] | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const load = useCallback(async () => {
    try {
      setHooks(await api<Webhook[]>('/api/webhooks'))
    } catch (caught) {
      setError(errorText(caught))
      setHooks([])
    }
  }, [api])

  useEffect(() => {
    void load()
  }, [load])

  const secretOk = draft
    ? (draft.id && !draft.secret) || (draft.secret.length >= 16 && draft.secret.length <= 256)
    : false
  const urlOk = draft ? /^https?:\/\/\S+$/i.test(draft.url.trim()) : false
  const canSave = !!draft && urlOk && secretOk && draft.events.length > 0 && !saving

  const save = async () => {
    if (!draft || !canSave) return
    setSaving(true)
    setError('')
    setNotice('')
    const body = {
      url: draft.url.trim(),
      events: draft.events,
      clients: draft.clients,
      enabled: draft.enabled,
      ...(draft.secret ? { secret: draft.secret } : {}),
    }
    try {
      if (draft.id) await api(`/api/webhooks/${encodeURIComponent(draft.id)}`, 'PATCH', body)
      else await api('/api/webhooks', 'POST', body)
      setNotice(draft.id ? 'Webhook saved' : 'Webhook added. Keep the secret to check signatures.')
      setDraft(null)
      await load()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setSaving(false)
    }
  }

  const toggle = async (hook: Webhook) => {
    setError('')
    try {
      await api(`/api/webhooks/${encodeURIComponent(hook.id)}`, 'PATCH', { enabled: !hook.enabled })
      await load()
    } catch (caught) {
      setError(errorText(caught))
    }
  }

  const remove = async (hook: Webhook) => {
    setError('')
    setNotice('')
    try {
      await api(`/api/webhooks/${encodeURIComponent(hook.id)}`, 'DELETE')
      setNotice('Webhook deleted')
      await load()
    } catch (caught) {
      setError(errorText(caught))
    }
  }

  const test = async (hook: Webhook) => {
    setTesting(hook.id)
    setError('')
    setNotice('')
    try {
      const result = await api<{ ok: boolean; status?: number; error?: string }>(
        `/api/webhooks/${encodeURIComponent(hook.id)}/test`,
        'POST',
      )
      if (result.ok) setNotice(`Test delivered (HTTP ${result.status}).`)
      else
        setError(
          result.error ? `Test failed: ${result.error}` : `Test failed (HTTP ${result.status}).`,
        )
      await load()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setTesting('')
    }
  }

  const clientName = (id: string) => clients.find((c) => c.id === id)?.name || id.slice(0, 8)

  return (
    <Block
      title="Webhooks"
      hint="Send a signed HTTPS request when a session finishes, fails or needs you. The body is signed with HMAC-SHA256 in the X-OSB-Signature header."
    >
      {error ? <Notice tone="error">{error}</Notice> : null}
      {notice ? <Notice tone="success">{notice}</Notice> : null}

      {draft ? (
        <div className="osb-hook-form">
          <label className="osb-hook-field">
            <span>URL</span>
            <input
              className="osb-input"
              inputMode="url"
              autoComplete="off"
              placeholder="https://example.com/hooks/opencode"
              value={draft.url}
              aria-invalid={!!draft.url && !urlOk}
              onChange={(e) => setDraft({ ...draft, url: e.target.value })}
            />
          </label>
          <label className="osb-hook-field">
            <span>Secret</span>
            <span className="osb-hook-secret">
              <input
                className="osb-input osb-mono"
                autoComplete="off"
                spellCheck={false}
                placeholder={
                  draft.id ? 'Leave empty to keep the saved secret' : '16 to 256 characters'
                }
                value={draft.secret}
                aria-invalid={!!draft.secret && !secretOk}
                onChange={(e) => setDraft({ ...draft, secret: e.target.value })}
              />
              <Btn
                size="xs"
                variant="outline"
                onClick={() => setDraft({ ...draft, secret: randomSecret() })}
              >
                Generate
              </Btn>
            </span>
            <small>
              {draft.secret && !secretOk
                ? 'Use 16 to 256 characters.'
                : 'Stored encrypted and never shown again. Copy it before saving.'}
            </small>
          </label>

          <fieldset className="osb-hook-set">
            <legend>Send when</legend>
            <div className="osb-hook-checks">
              {EVENTS.map((event) => (
                <Check
                  key={event.id}
                  className="osb-hook-check"
                  checked={draft.events.includes(event.id)}
                  onChange={(c) =>
                    setDraft({
                      ...draft,
                      events: c
                        ? [...draft.events, event.id]
                        : draft.events.filter((id) => id !== event.id),
                    })
                  }
                >
                  <span>{event.label}</span> <code>{event.id}</code>
                </Check>
              ))}
            </div>
            {draft.events.length === 0 ? (
              <small className="osb-field-error">Pick at least one.</small>
            ) : null}
          </fieldset>

          {clients.length ? (
            <fieldset className="osb-hook-set">
              <legend>Computers</legend>
              <div className="osb-hook-checks">
                <Check
                  className="osb-hook-check"
                  checked={draft.clients.length === 0}
                  onChange={() => setDraft({ ...draft, clients: [] })}
                >
                  All computers
                </Check>
                {clients.map((client) => (
                  <Check
                    key={client.id}
                    className="osb-hook-check"
                    checked={draft.clients.includes(client.id)}
                    onChange={(c) =>
                      setDraft({
                        ...draft,
                        clients: c
                          ? [...draft.clients, client.id]
                          : draft.clients.filter((id) => id !== client.id),
                      })
                    }
                  >
                    {client.name || client.id.slice(0, 8)}
                  </Check>
                ))}
              </div>
            </fieldset>
          ) : null}

          <Check
            className="osb-hook-check"
            checked={draft.enabled}
            onChange={(c) => setDraft({ ...draft, enabled: c })}
          >
            Enabled
          </Check>

          <div className="osb-hook-actions">
            <Btn variant="outline" disabled={saving} onClick={() => setDraft(null)}>
              Cancel
            </Btn>
            <Btn variant="primary" loading={saving} disabled={!canSave} onClick={() => void save()}>
              {draft.id ? 'Save webhook' : 'Add webhook'}
            </Btn>
          </div>
        </div>
      ) : (
        <div>
          <Btn
            variant="outline"
            icon={<LuPlus {...ICON_SMALL} />}
            onClick={() =>
              setDraft({
                id: '',
                url: '',
                secret: randomSecret(),
                events: ['session.idle', 'session.failed', 'permission.asked', 'form.created'],
                clients: [],
                enabled: true,
              })
            }
          >
            Add webhook
          </Btn>
        </div>
      )}

      {hooks === null ? (
        <span role="status">
          <Spinner /> Loading…
        </span>
      ) : hooks.length === 0 ? (
        draft ? null : (
          <Empty>No webhooks yet.</Empty>
        )
      ) : (
        <ul className="osb-hooks">
          {hooks.map((hook) => (
            <li key={hook.id} className={'osb-hook' + (hook.enabled ? '' : ' is-off')}>
              <div className="osb-hook-main">
                <div className="osb-hook-url">
                  <LuWebhook {...ICON_SMALL} />
                  <span className="osb-mono">{hook.url}</span>
                </div>
                <div className="osb-hook-meta">
                  {hook.enabled ? null : <Tag>Off</Tag>}
                  {hook.last_status ? (
                    <Tag tone={statusTone(hook.last_status)}>Last: {hook.last_status}</Tag>
                  ) : (
                    <Tag>Not sent yet</Tag>
                  )}
                  <span className="osb-hook-events">
                    {hook.events
                      .map((id) => EVENTS.find((event) => event.id === id)?.label ?? id)
                      .join(' · ')}
                  </span>
                  <span className="osb-hook-events">
                    {hook.clients.length
                      ? hook.clients.map(clientName).join(', ')
                      : 'All computers'}
                  </span>
                </div>
              </div>
              <div className="osb-hook-row-actions">
                <Btn
                  size="xs"
                  variant="outline"
                  icon={<LuSend {...ICON_SMALL} />}
                  loading={testing === hook.id}
                  disabled={!!testing}
                  onClick={() => void test(hook)}
                >
                  Test
                </Btn>
                <Btn size="xs" variant="outline" onClick={() => void toggle(hook)}>
                  {hook.enabled ? 'Turn off' : 'Turn on'}
                </Btn>
                <Btn
                  size="xs"
                  variant="outline"
                  disabled={!!draft}
                  onClick={() =>
                    setDraft({
                      id: hook.id,
                      url: hook.url,
                      secret: '',
                      events: hook.events,
                      clients: hook.clients,
                      enabled: hook.enabled,
                    })
                  }
                >
                  Edit
                </Btn>
                <ConfirmButton
                  label="Delete"
                  confirmLabel="Delete webhook"
                  onConfirm={() => void remove(hook)}
                />
              </div>
            </li>
          ))}
        </ul>
      )}
    </Block>
  )
}
