import { useEffect, useMemo, useState, type RefObject } from 'react'
import { Checkbox } from '@chakra-ui/react'
import { LuPlus, LuSearch, LuX } from 'react-icons/lu'
import { letterOf, projectFor, projectLabel, shortId, timeAgo, inProject } from './format'
import { PluginSlot } from './plugins/PluginViews'
import type { Credential, Device, ManagerViewProps, SettingsFile } from './types'
import {
  Block,
  Btn,
  ConfirmButton,
  Empty,
  ICON,
  ICON_SMALL,
  Notice,
  Page,
  Spinner,
  StatusDot,
  Tag,
} from './ui'

/* ---------- Connect guide ---------- */

function isLocalUrl(url: string) {
  return /^https?:\/\/(localhost|127\.|\[::1\]|0\.0\.0\.0)/i.test(url)
}

export function ConnectGuide({ publicUrl }: { publicUrl: string }) {
  const [copied, setCopied] = useState(false)
  const url = publicUrl.trim().replace(/\/+$/, '')
  const command = `npx github:dtvnpoc/osbplugin install --host ${url || '<publicUrl>'}`
  const insecure = url !== '' && !url.toLowerCase().startsWith('https://') && !isLocalUrl(url)
  const local = url !== '' && isLocalUrl(url)

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      setCopied(false)
    }
  }

  return (
    <Block
      title="Connect a new OpenCode"
      hint="Run this on the machine where OpenCode is installed."
    >
      <div className="osb-stack">
        <div className="osb-command">
          <code className="osb-command-text">{command}</code>
          <Btn size="xs" variant={copied ? 'primary' : 'outline'} onClick={copy} disabled={!url}>
            {copied ? 'Copied' : 'Copy'}
          </Btn>
        </div>

        {!url ? (
          <Notice tone="warning">
            The server has no public URL configured (OSB_PUBLIC_URL), so the command cannot be
            filled in. Replace &lt;publicUrl&gt; with the address this page is served from.
          </Notice>
        ) : null}
        {insecure ? (
          <Notice tone="warning">
            This URL is not HTTPS. Use an HTTPS address for anything outside this machine, because
            sign-in codes and settings travel over it.
          </Notice>
        ) : null}
        {local ? (
          <Notice tone="info">
            This is a local address. It only works for OpenCode on this same machine. For other
            machines, expose the manager through a public HTTPS URL.
          </Notice>
        ) : null}

        <ol className="osb-steps">
          <li>
            <strong>Run the command.</strong> It installs the plugin into OpenCode.
          </li>
          <li>
            <strong>Open OpenCode.</strong> The plugin opens an <em>Auth</em> dialog showing a link
            and a short code.
          </li>
          <li>
            <strong>Approve it here.</strong> The request appears under <em>Devices</em> with its
            name, location and code. Check that the code matches the dialog, then approve.
          </li>
        </ol>
        <p className="osb-hint">
          The plugin connects outwards to this manager, so the machine needs no open ports. Works
          through any public HTTPS address, for example a Cloudflare Tunnel pointing at this server.
        </p>
      </div>
    </Block>
  )
}

/* ---------- Home: search, sessions, selected client ---------- */

export function HomePage({
  clients,
  settings,
  publicUrl,
  busy,
  sessions,
  projects,
  selectedClient,
  query,
  onQuery,
  searchRef,
  projectId,
  onClearProject,
  onOpenSession,
  onNewSession,
  onSync,
  onRevoke,
}: ManagerViewProps & {
  query: string
  onQuery: (value: string) => void
  searchRef: RefObject<HTMLInputElement | null>
  projectId: string
  onClearProject: () => void
  onOpenSession: (id: string) => void
  onNewSession: (title: string) => void
}) {
  const [creating, setCreating] = useState(false)
  const [title, setTitle] = useState('')

  const client = clients.find((c) => c.id === selectedClient)
  const offline = !!client && !client.online
  const project = projects.find((p) => p.id === projectId)
  const current = settings?.revision ?? null

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return sessions
      .filter((session) => {
        if (project && !inProject(session.directory, project)) return false
        if (!needle) return true
        const haystack = [session.title, session.directory ?? '', projectLabel(session, projects)]
          .join(' ')
          .toLowerCase()
        return haystack.includes(needle)
      })
      .sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0))
  }, [sessions, projects, project, query])

  if (clients.length === 0) {
    return (
      <Page
        title="Welcome"
        hint="No OpenCode client is connected yet. Follow the steps below to add the first one."
      >
        <ConnectGuide publicUrl={publicUrl} />
      </Page>
    )
  }

  const upToDate = !!client && current !== null && client.applied_revision === current

  return (
    <div className="osb-scroll">
      <div className="osb-page osb-page-wide">
        <label className="osb-search">
          <LuSearch {...ICON} />
          <input
            ref={searchRef}
            type="search"
            placeholder="Search sessions…"
            aria-label="Search sessions"
            value={query}
            onChange={(e) => onQuery(e.target.value)}
          />
        </label>

        {client ? (
          <section className="osb-client">
            <div className="osb-client-main">
              <div className="osb-client-name">
                <StatusDot on={client.online} />
                <strong className="osb-ellipsis">{client.name || 'Unnamed client'}</strong>
                <Tag tone={client.online ? 'ok' : 'neutral'}>
                  {client.online ? 'online' : 'offline'}
                </Tag>
              </div>
              <div className="osb-client-meta osb-mono osb-ellipsis">
                {client.location || '—'} · {shortId(client.id)}
              </div>
              <div className="osb-client-tags">
                <Tag tone={client.sync_error ? 'bad' : upToDate ? 'ok' : 'warn'}>
                  {client.applied_revision === null
                    ? 'never applied'
                    : `applied rev ${client.applied_revision}`}
                  {current !== null && !upToDate && client.applied_revision !== null
                    ? ` / ${current}`
                    : ''}
                </Tag>
                {client.sync_error ? (
                  <span className="osb-client-error osb-wrap">{client.sync_error}</span>
                ) : null}
              </div>
            </div>
            <div className="osb-client-actions">
              <Btn
                size="xs"
                variant="outline"
                disabled={busy || !client.online}
                onClick={() => onSync(client.id)}
              >
                Sync now
              </Btn>
              <ConfirmButton
                label="Revoke"
                confirmLabel="Confirm revoke"
                disabled={busy}
                onConfirm={() => onRevoke(client.id)}
              />
            </div>
          </section>
        ) : null}

        <PluginSlot name="home.main" />

        {offline ? (
          <Notice tone="warning">
            This client is offline. Lists below may be stale and nothing can be sent until it
            reconnects.
          </Notice>
        ) : null}

        <div className="osb-group-head">
          <div className="osb-group-title">
            <span>Sessions</span>
            {project ? (
              <button type="button" className="osb-group-filter" onClick={onClearProject}>
                <span className="osb-ellipsis">{project.name || project.directory}</span>
                <LuX {...ICON_SMALL} />
              </button>
            ) : (
              <span className="osb-group-count">{visible.length}</span>
            )}
          </div>
          <button
            type="button"
            className="osb-text-action"
            disabled={busy || !client || offline}
            onClick={() => setCreating((open) => !open)}
          >
            <LuPlus {...ICON_SMALL} />
            New session
          </button>
        </div>

        {creating ? (
          <form
            className="osb-create"
            onSubmit={(e) => {
              e.preventDefault()
              onNewSession(title.trim())
              setTitle('')
              setCreating(false)
            }}
          >
            <input
              className="osb-input"
              autoFocus
              placeholder="Session title (optional)"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setCreating(false)
              }}
            />
            <Btn type="submit" variant="primary" disabled={busy || offline}>
              Create
            </Btn>
            <Btn variant="ghost" onClick={() => setCreating(false)}>
              Cancel
            </Btn>
          </form>
        ) : null}

        {sessions.length === 0 ? (
          <Empty>
            {offline ? 'No sessions available while offline.' : 'No sessions on this client.'}
          </Empty>
        ) : visible.length === 0 ? (
          <Empty>No sessions match.</Empty>
        ) : (
          <ul className="osb-rows">
            {visible.map((session) => {
              const owner = projectFor(session, projects)
              const label = projectLabel(session, projects)
              return (
                <li key={session.id}>
                  <button
                    type="button"
                    className="osb-row"
                    title={
                      session.directory ? `${session.title}\n${session.directory}` : session.title
                    }
                    onClick={() => onOpenSession(session.id)}
                  >
                    <span className="osb-badge">
                      {letterOf(owner?.name || session.directory || session.title)}
                    </span>
                    <span className="osb-row-title">{session.title || 'Untitled'}</span>
                    <span className="osb-row-project">{label}</span>
                    {session.busy ? <Spinner /> : null}
                    {session.updated ? (
                      <span className="osb-row-time">{timeAgo(session.updated)}</span>
                    ) : null}
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )
}

/* ---------- Settings editor ---------- */

function isValidPath(p: string) {
  if (!p || p.startsWith('/') || p.includes('\\') || /^[a-zA-Z]:/.test(p)) return false
  if (p.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) return false
  return /\.jsonc?$/.test(p)
}

function jsonError(path: string, content: string): string | null {
  if (!path.endsWith('.json')) return null // jsonc: comments allowed, skip strict parse
  try {
    JSON.parse(content)
    return null
  } catch (e) {
    return e instanceof Error ? e.message : 'Invalid JSON'
  }
}

export function SettingsPage({ settings, busy, onSaveSettings }: ManagerViewProps) {
  const [files, setFiles] = useState<SettingsFile[]>([])
  const [creds, setCreds] = useState<Credential[]>([])
  const [revealed, setRevealed] = useState<Record<number, boolean>>({})
  const [newPath, setNewPath] = useState('')
  const [confirmSave, setConfirmSave] = useState(false)

  const reset = () => {
    setFiles(settings ? settings.files.map((f) => ({ ...f })) : [])
    setCreds(settings ? settings.credentials.map((c) => ({ ...c })) : [])
    setRevealed({})
    setConfirmSave(false)
  }
  useEffect(reset, [settings])

  const dirty = useMemo(() => {
    if (!settings) return false
    return (
      JSON.stringify(files) !== JSON.stringify(settings.files) ||
      JSON.stringify(creds) !== JSON.stringify(settings.credentials)
    )
  }, [files, creds, settings])

  const problems = useMemo(() => {
    const out: string[] = []
    const seen = new Set<string>()
    files.forEach((f) => {
      if (!isValidPath(f.path))
        out.push(`${f.path || '(empty path)'}: path must be a relative .json/.jsonc name`)
      if (seen.has(f.path)) out.push(`${f.path}: duplicate path`)
      seen.add(f.path)
      const err = jsonError(f.path, f.content)
      if (err) out.push(`${f.path}: ${err}`)
    })
    creds.forEach((c, i) => {
      if (!c.provider.trim() || !c.key)
        out.push(`Credential #${i + 1}: provider and key are required`)
    })
    return out
  }, [files, creds])

  if (!settings) {
    return (
      <Page title="Settings sync">
        <Empty>Settings not loaded yet.</Empty>
      </Page>
    )
  }

  const addFile = () => {
    const p = newPath.trim()
    if (!p) return
    setFiles([...files, { path: p, content: '{\n}\n' }])
    setNewPath('')
  }

  return (
    <Page
      title="Settings sync"
      hint={`Server revision ${settings.revision}. Saving pushes these files to every connected client.`}
    >
      <Notice tone="info" title="How sync works">
        Saving pushes these files to every connected client. Each file fully replaces the client
        copy (a backup is kept next to it). Removing a file here only stops managing it — it is{' '}
        <strong>not deleted</strong> on clients. Delete or restore it locally if needed.
      </Notice>

      <Block title="Config files" hint="Paths are relative to the OpenCode config folder.">
        <div className="osb-stack">
          {files.length === 0 ? <Empty>No managed files.</Empty> : null}
          {files.map((f, i) => {
            const err = jsonError(f.path, f.content)
            const badPath = !isValidPath(f.path)
            return (
              <div key={i} className="osb-file">
                <div className="osb-file-head">
                  <input
                    className="osb-input osb-mono"
                    value={f.path}
                    aria-label="File path"
                    aria-invalid={badPath || undefined}
                    onChange={(e) =>
                      setFiles(files.map((x, j) => (j === i ? { ...x, path: e.target.value } : x)))
                    }
                  />
                  <Tag tone={err || badPath ? 'bad' : 'ok'}>
                    {badPath
                      ? 'bad path'
                      : err
                        ? 'invalid JSON'
                        : f.path.endsWith('.jsonc')
                          ? 'jsonc'
                          : 'valid'}
                  </Tag>
                  <ConfirmButton
                    label="Remove"
                    confirmLabel="Stop managing"
                    onConfirm={() => setFiles(files.filter((_, j) => j !== i))}
                  />
                </div>
                <textarea
                  className="osb-code"
                  spellCheck={false}
                  aria-label={`Content of ${f.path}`}
                  rows={Math.min(18, Math.max(6, f.content.split('\n').length + 1))}
                  value={f.content}
                  onChange={(e) =>
                    setFiles(files.map((x, j) => (j === i ? { ...x, content: e.target.value } : x)))
                  }
                />
                {err ? <p className="osb-field-error">{err}</p> : null}
              </div>
            )
          })}
          <div className="osb-inline">
            <input
              className="osb-input osb-mono"
              placeholder="e.g. opencode.json or oh-my-opencode-slim.json"
              value={newPath}
              onChange={(e) => setNewPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  addFile()
                }
              }}
            />
            <Btn variant="outline" onClick={addFile} disabled={!newPath.trim()}>
              Add file
            </Btn>
          </div>
        </div>
      </Block>

      <Block
        id="provider-keys"
        title="Provider API keys"
        hint="Applied through OpenCode's key integration. OAuth logins and local auth stores are never synced."
      >
        <div className="osb-stack">
          {creds.length === 0 ? <Empty>No provider keys.</Empty> : null}
          {creds.map((c, i) => (
            <div key={i} className="osb-cred">
              <input
                className="osb-input osb-cred-provider"
                placeholder="provider (e.g. anthropic)"
                aria-label="Provider"
                value={c.provider}
                onChange={(e) =>
                  setCreds(creds.map((x, j) => (j === i ? { ...x, provider: e.target.value } : x)))
                }
              />
              <input
                className="osb-input osb-mono osb-cred-key"
                type={revealed[i] ? 'text' : 'password'}
                autoComplete="off"
                placeholder="API key"
                aria-label="API key"
                value={c.key}
                onChange={(e) =>
                  setCreds(creds.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)))
                }
              />
              <Btn
                size="xs"
                variant="ghost"
                onClick={() => setRevealed({ ...revealed, [i]: !revealed[i] })}
              >
                {revealed[i] ? 'Hide' : 'Show'}
              </Btn>
              <ConfirmButton
                label="Remove"
                confirmLabel="Confirm"
                onConfirm={() => setCreds(creds.filter((_, j) => j !== i))}
              />
            </div>
          ))}
          <div>
            <Btn variant="outline" onClick={() => setCreds([...creds, { provider: '', key: '' }])}>
              Add key
            </Btn>
          </div>
        </div>
      </Block>

      <div className={'osb-savebar' + (dirty ? ' is-dirty' : '')}>
        <div className="osb-savebar-info">
          {problems.length ? (
            problems.slice(0, 4).map((problem) => (
              <p key={problem} className="osb-field-error osb-wrap">
                {problem}
              </p>
            ))
          ) : (
            <p className="osb-muted">{dirty ? 'Unsaved changes.' : 'No changes.'}</p>
          )}
        </div>
        <div className="osb-savebar-actions">
          <Btn variant="ghost" disabled={!dirty} onClick={reset}>
            Discard
          </Btn>
          {confirmSave ? (
            <>
              <span className="osb-savebar-ask">Overwrite files on all clients?</span>
              <Btn
                variant="primary"
                loading={busy}
                onClick={() => {
                  setConfirmSave(false)
                  onSaveSettings({ revision: settings.revision, files, credentials: creds })
                }}
              >
                Save &amp; push
              </Btn>
              <Btn variant="outline" onClick={() => setConfirmSave(false)}>
                Cancel
              </Btn>
            </>
          ) : (
            <Btn
              variant="primary"
              disabled={!dirty || problems.length > 0 || busy}
              onClick={() => setConfirmSave(true)}
            >
              Save settings
            </Btn>
          )}
        </div>
      </div>
    </Page>
  )
}

/* ---------- Devices ---------- */

function DeviceCard({
  device,
  highlighted,
  busy,
  onApprove,
  onDeny,
}: {
  device: Device
  highlighted: boolean
  busy: boolean
  onApprove: (code: string) => void
  onDeny: (code: string) => void
}) {
  const [ack, setAck] = useState(false)

  return (
    <div className={'osb-device' + (highlighted ? ' is-highlighted' : '')}>
      <div className="osb-device-top">
        <span className="osb-code-chip" aria-label={`Device code ${device.user_code}`}>
          {device.user_code}
        </span>
        {highlighted ? <Tag>from your link</Tag> : null}
      </div>
      <dl className="osb-facts">
        <div>
          <dt>Device name</dt>
          <dd>{device.name || 'Unnamed device'}</dd>
        </div>
        <div>
          <dt>Location</dt>
          <dd className="osb-mono osb-wrap">{device.location || 'Not reported'}</dd>
        </div>
      </dl>
      <p className="osb-hint">
        Compare the code with the Auth dialog in OpenCode before approving.
      </p>
      <Checkbox.Root
        className="osb-check"
        size="sm"
        colorPalette="gray"
        checked={ack}
        onCheckedChange={(d) => setAck(d.checked === true)}
      >
        <Checkbox.HiddenInput />
        <Checkbox.Control />
        <Checkbox.Label>
          I started this enrollment and the code matches what the device shows. It will get access
          to managed settings and keys.
        </Checkbox.Label>
      </Checkbox.Root>
      <div className="osb-device-actions">
        <Btn variant="primary" disabled={!ack || busy} onClick={() => onApprove(device.user_code)}>
          Approve
        </Btn>
        <Btn variant="outline" disabled={busy} onClick={() => onDeny(device.user_code)}>
          Deny
        </Btn>
      </div>
    </div>
  )
}

export function DevicesPage({ devices, approvalCode, busy, onApprove, onDeny }: ManagerViewProps) {
  const clean = (s: string) => s.replace(/[^a-z0-9]/gi, '').toUpperCase()
  const linked = approvalCode
    ? devices.find((d) => clean(d.user_code) === clean(approvalCode))
    : undefined
  const ordered = linked ? [linked, ...devices.filter((d) => d !== linked)] : devices

  return (
    <Page
      title="Devices"
      hint="Plugins request access with a short code. Only approve codes you started yourself."
    >
      {approvalCode && !linked ? (
        <Notice tone="warning">
          Code <span className="osb-mono">{approvalCode}</span> is not pending. It may have expired
          or already been handled.
        </Notice>
      ) : null}
      {ordered.length === 0 ? (
        <Empty>No devices waiting for approval.</Empty>
      ) : (
        <div className="osb-device-grid">
          {ordered.map((d) => (
            <DeviceCard
              key={d.user_code}
              device={d}
              highlighted={d === linked}
              busy={busy}
              onApprove={onApprove}
              onDeny={onDeny}
            />
          ))}
        </div>
      )}
    </Page>
  )
}

/* ---------- Sandboxes ---------- */

function statusTone(status: string): 'ok' | 'bad' | 'warn' | 'neutral' {
  if (status === 'running') return 'ok'
  if (status === 'stopped' || status === 'exited') return 'neutral'
  if (status === 'error' || status === 'failed') return 'bad'
  return 'warn'
}

export function SandboxesPage({
  sandboxes,
  clients,
  busy,
  onCreateSandbox,
  onSandboxAction,
}: ManagerViewProps) {
  const [name, setName] = useState('')

  return (
    <Page
      title="Sandboxes"
      hint="Isolated containers with OpenCode and the plugin preinstalled. Requires Docker to be enabled on the server."
    >
      <form
        className="osb-inline"
        onSubmit={(e) => {
          e.preventDefault()
          if (!name.trim()) return
          onCreateSandbox(name.trim())
          setName('')
        }}
      >
        <input
          className="osb-input"
          placeholder="Sandbox name"
          aria-label="Sandbox name"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Btn type="submit" variant="primary" disabled={busy || !name.trim()}>
          Create sandbox
        </Btn>
      </form>

      <Notice tone="info" title="Persistent workspace">
        Each sandbox keeps its own workspace, config and data volumes under its workspace root.
        Stopping a sandbox keeps them;{' '}
        <strong>
          deleting a sandbox permanently removes those volumes and everything in them.
        </strong>{' '}
        Nothing from the host is mounted.
      </Notice>

      {sandboxes.length === 0 ? (
        <Empty>No sandboxes.</Empty>
      ) : (
        <ul className="osb-list">
          {sandboxes.map((s) => {
            const owner = s.client_id ? clients.find((c) => c.id === s.client_id) : undefined
            const running = s.status === 'running'
            return (
              <li key={s.id} className="osb-item">
                <div className="osb-item-main">
                  <div className="osb-item-title">
                    <strong className="osb-ellipsis">{s.name}</strong>
                    <Tag tone={statusTone(s.status)}>{s.status}</Tag>
                  </div>
                  <div className="osb-item-sub osb-mono osb-wrap">
                    {shortId(s.id)} · client{' '}
                    {owner
                      ? `${owner.name} (${owner.online ? 'online' : 'offline'})`
                      : s.client_id
                        ? shortId(s.client_id)
                        : 'not connected'}
                  </div>
                </div>
                <div className="osb-item-actions">
                  <Btn
                    size="xs"
                    variant="outline"
                    disabled={busy || running}
                    onClick={() => onSandboxAction(s.id, 'start')}
                  >
                    Start
                  </Btn>
                  <Btn
                    size="xs"
                    variant="outline"
                    disabled={busy || !running}
                    onClick={() => onSandboxAction(s.id, 'stop')}
                  >
                    Stop
                  </Btn>
                  <ConfirmButton
                    label="Delete"
                    confirmLabel="Delete workspace & data"
                    disabled={busy}
                    onConfirm={() => onSandboxAction(s.id, 'delete')}
                  />
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </Page>
  )
}
