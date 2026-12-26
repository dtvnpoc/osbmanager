export { SettingsPage } from './sync/SettingsPage'
import { useMemo, useState, type RefObject } from 'react'
import { Checkbox, Switch } from '@chakra-ui/react'
import { LuArchive, LuCode, LuPlus, LuSearch, LuUpload, LuX } from 'react-icons/lu'
import { letterOf, projectFor, projectLabel, shortId, syncErrorText, timeAgo, inProject } from './format'
import { PluginSlot } from './plugins/PluginViews'
import { SessionBadge } from './LiveBadges'
import { VscodeProfileCard } from './VscodeProfile'
import { GitProfileCard } from './GitProfile'
import type { Device, ManagerViewProps, Sandbox } from './types'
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

/**
 * Docker-in-Docker for one sandbox. Turning it on restarts the container privileged, so it
 * asks first: a privileged container can reach the host.
 */
function DockerSwitch({
  sandbox,
  disabled,
  onChange,
}: {
  sandbox: Sandbox
  disabled: boolean
  onChange: (on: boolean) => void
}) {
  const [asking, setAsking] = useState(false)
  const on = !!sandbox.docker
  return (
    <div className="osb-sandbox-docker">
      <Switch.Root
        className="osb-sandbox-sync"
        size="sm"
        colorPalette="orange"
        checked={on || asking}
        disabled={disabled}
        onCheckedChange={(d) => {
          if (d.checked) setAsking(true)
          else {
            setAsking(false)
            onChange(false)
          }
        }}
      >
        <Switch.HiddenInput />
        <Switch.Control>
          <Switch.Thumb />
        </Switch.Control>
        <Switch.Label>Docker (privileged)</Switch.Label>
      </Switch.Root>
      {asking && !on ? (
        <div className="osb-sandbox-docker-warn" role="alert">
          <p className="osb-wrap">
            The sandbox restarts <strong>privileged</strong> with its own Docker, so agents can run
            containers. Docker isn't preinstalled: the agent installs it. The host's Docker is never
            shared, but a privileged container can break out to the host, so only turn this on for
            agents and code you trust. The workspace is kept.
          </p>
          <div className="osb-item-actions">
            <Btn size="xs" variant="ghost" onClick={() => setAsking(false)}>
              Cancel
            </Btn>
            <Btn
              size="xs"
              variant="primary"
              onClick={() => {
                setAsking(false)
                onChange(true)
              }}
            >
              Restart with Docker
            </Btn>
          </div>
        </div>
      ) : null}
    </div>
  )
}

/* ---------- Connect guide ---------- */

/** osbplugin release whose installer the Connect page offers; matches OSBPLUGIN_REF in deploy/Dockerfile. */
// npm dist-tag for the newest published installer. Pin a version again once the
// npm workflow can publish (it needs a Trusted Publisher on npmjs.com).
const SETUP_VERSION = 'latest'

function isLocalUrl(url: string) {
  return /^https?:\/\/(localhost|127\.|\[::1\]|0\.0\.0\.0)/i.test(url)
}

export function ConnectGuide({ publicUrl }: { publicUrl: string }) {
  const [copied, setCopied] = useState(false)
  const url = publicUrl.trim().replace(/\/+$/, '')
  // The npm installer of the release this manager was built for.
  const command = `npx --yes @thedtvn/osb-setup@${SETUP_VERSION} --host ${url || '<publicUrl>'} --sync`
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
            <strong>Run the command.</strong> This enables settings, skills and login sync. Add{' '}
            <code>--no-sync-auth</code> to keep logins local.
          </li>
          <li>
            <strong>Open OpenCode.</strong> In Desktop, enable the OSB Manager extension and run{' '}
            <em>Connect to OSB Manager</em> from the command palette. In TUI, use /osb-auth.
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
  nextCursor,
  moreBusy,
  onLoadMore,
  projects,
  selectedClient,
  query,
  onQuery,
  searchRef,
  projectId,
  onClearProject,
  onOpenSession,
  bindSession,
  onNewSession,
  onOpenArchives,
  onOpenImport,
  onSync,
  onRevoke,
  sandboxes,
  onSandboxAction,
  sessionStatus,
}: ManagerViewProps & {
  query: string
  onQuery: (value: string) => void
  searchRef: RefObject<HTMLInputElement | null>
  projectId: string
  onClearProject: () => void
  onOpenSession: (id: string) => void
  /** Right-click / hold menu props for a session row. */
  bindSession?: (session: { id: string; clientId: string; title: string; directory?: string }) => Record<string, unknown>
  onNewSession: (title: string) => void
  onOpenArchives?: () => void
  onOpenImport?: () => void
}) {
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
  // The sandbox this client runs in, when it has VS Code.
  const codeSandbox = client
    ? sandboxes.find((s) => s.client_id === client.id && s.status === 'running' && s.code)
    : undefined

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
                <Tag
                  tone={
                    client.sync_error || client.conflicts.length ? 'bad' : upToDate ? 'ok' : 'warn'
                  }
                >
                  {client.sync === false
                    ? 'Sync off'
                    : client.conflicts.length
                      ? `${client.conflicts.length} conflicts`
                      : client.applied_revision === null
                        ? 'never applied'
                        : 'Synced'}
                  {client.sync &&
                  !client.conflicts.length &&
                  current !== null &&
                  !upToDate &&
                  client.applied_revision !== null
                    ? ' / updating'
                    : ''}
                </Tag>
                {client.sync_error ? (
                  <span className="osb-client-error osb-wrap">{syncErrorText(client.sync_error)}</span>
                ) : null}
              </div>
            </div>
            <div className="osb-client-actions">
              {codeSandbox ? (
                <Btn
                  size="xs"
                  variant="primary"
                  icon={<LuCode {...ICON_SMALL} />}
                  disabled={busy}
                  title="Open VS Code for this sandbox in a new tab"
                  onClick={() => onSandboxAction(codeSandbox.id, 'code')}
                >
                  VS Code
                </Btn>
              ) : null}
              <Btn
                size="xs"
                variant="outline"
                disabled={busy || !client.sync}
                onClick={() => onSync(client.id)}
              >
                Sync now
              </Btn>
              {/* A sandbox's client is managed from the Sandboxes page (stop, update, delete). */}
              {sandboxes.some((s) => s.client_id === client.id) ? null : (
                <ConfirmButton
                  label="Revoke"
                  confirmLabel="Confirm revoke"
                  disabled={busy}
                  onConfirm={() => onRevoke(client.id)}
                />
              )}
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
          <div className="osb-session-list-actions">
            {onOpenImport ? (
              <button type="button" className="osb-text-action" onClick={onOpenImport}>
                <LuUpload {...ICON_SMALL} /> Import
              </button>
            ) : null}
            {onOpenArchives ? (
              <button type="button" className="osb-text-action" onClick={onOpenArchives}>
                <LuArchive {...ICON_SMALL} /> Archived
              </button>
            ) : null}
            <button type="button" className="osb-text-action" disabled={busy || !client || offline} onClick={() => onNewSession('')}>
              <LuPlus {...ICON_SMALL} /> New session
            </button>
          </div>
        </div>

        {sessions.length === 0 ? (
          <Empty>
            {offline ? 'No sessions available while offline.' : 'No sessions on this client.'}
          </Empty>
        ) : visible.length === 0 ? (
          <Empty>No sessions match.</Empty>
        ) : (
          <div>
            {[true, false].map((running) => {
              const group = visible.filter((s) => !!s.busy === running)
              if (!group.length) return null
              return (
                <div key={String(running)}>
                  <div className="osb-group-head">
                    <span>{running ? 'Running' : 'Recent'}</span>
                  </div>
                  <ul className="osb-rows">
                    {group.map((session) => {
                      const owner = projectFor(session, projects)
                      const label = projectLabel(session, projects)
                      return (
                        <li key={session.id}>
                          <button
                            type="button"
                            {...bindSession?.({
                              id: session.id,
                              clientId: selectedClient,
                              title: session.title,
                              directory: session.directory,
                            })}
                            className="osb-row osb-hold"
                            title={
                              session.directory
                                ? `${session.title}\n${session.directory}`
                                : session.title
                            }
                            onClick={() => onOpenSession(session.id)}
                          >
                            <span className="osb-badge">
                              {letterOf(owner?.name || session.directory || session.title)}
                            </span>
                            <span className="osb-row-title">{session.title || 'Untitled'}</span>
                            <span className="osb-row-project">{label}</span>
                            {sessionStatus?.[session.id] ? (
                              <SessionBadge entry={sessionStatus[session.id]} />
                            ) : session.busy ? (
                              <Spinner />
                            ) : null}
                            {session.updated ? (
                              <span className="osb-row-time">{timeAgo(session.updated)}</span>
                            ) : null}
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )
            })}
          </div>
        )}
        {nextCursor && (
          <Btn disabled={moreBusy || offline} onClick={onLoadMore}>
            Load more
          </Btn>
        )}
      </div>
    </div>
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
  syncApi,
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
        Each sandbox keeps its own workspace and OpenCode data in a folder on the Docker host, and
        shares the synced config read-only. Stopping a sandbox keeps them;{' '}
        <strong>deleting a sandbox permanently removes its folder and everything in it.</strong>{' '}
        Nothing else from the host is mounted.
      </Notice>

      {sandboxes.length === 0 ? (
        <Empty>No sandboxes.</Empty>
      ) : (
        <ul className="osb-list">
          {sandboxes.map((s) => {
            const owner = s.client_id ? clients.find((c) => c.id === s.client_id) : undefined
            const running = s.status === 'running'
            // Its client was revoked: the container is stopped until Update makes a new one.
            const revoked = !!s.client_id && !owner
            if (s.status === 'creating' || s.status === 'failed') {
              return (
                <li key={s.id} className="osb-item">
                  <div className="osb-item-main">
                    <div className="osb-item-title">
                      <strong className="osb-ellipsis">{s.name}</strong>
                      <Tag tone={statusTone(s.status)}>{s.status}</Tag>
                    </div>
                    {s.status === 'creating' ? (
                      <div className="osb-item-sub">
                        <Spinner /> Setting up the container. The first sandbox downloads the worker
                        image (about 1 GB), so it can take a few minutes.
                      </div>
                    ) : (
                      <p className="osb-field-error osb-wrap">{s.error || 'Creation failed'}</p>
                    )}
                  </div>
                  {s.status === 'failed' ? (
                    <div className="osb-item-actions">
                      <Btn
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() => onSandboxAction(s.id, 'delete')}
                      >
                        Dismiss
                      </Btn>
                    </div>
                  ) : null}
                </li>
              )
            }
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
                      : revoked
                        ? 'revoked'
                        : 'not connected'}
                  </div>
                  {revoked ? (
                    <p className="osb-hint osb-wrap">
                      Its client was revoked, so the sandbox was stopped. Update gives it a new
                      client and starts it again; the workspace is kept.
                    </p>
                  ) : null}
                  <Switch.Root
                    className="osb-sandbox-sync"
                    size="sm"
                    colorPalette="green"
                    checked={s.vscode_sync !== false}
                    disabled={busy}
                    onCheckedChange={(d) => onSandboxAction(s.id, d.checked ? 'sync-on' : 'sync-off')}
                  >
                    <Switch.HiddenInput />
                    <Switch.Control>
                      <Switch.Thumb />
                    </Switch.Control>
                    <Switch.Label>VS Code settings sync</Switch.Label>
                  </Switch.Root>
                  <DockerSwitch
                    sandbox={s}
                    disabled={busy || revoked || s.status === 'creating'}
                    onChange={(on) => onSandboxAction(s.id, on ? 'docker-on' : 'docker-off')}
                  />
                </div>
                <div className="osb-item-actions osb-sandbox-actions">
                  {running && s.code ? (
                    <Btn
                      size="xs"
                      variant="primary"
                      icon={<LuCode {...ICON_SMALL} />}
                      disabled={busy}
                      title="Open VS Code for this sandbox in a new tab"
                      onClick={() => onSandboxAction(s.id, 'code')}
                    >
                      VS Code
                    </Btn>
                  ) : null}
                  {revoked || !s.code || s.status === 'missing' || s.status === 'exited' ? (
                    <span title="Recreates the container from the latest image. The workspace is kept.">
                      <ConfirmButton
                        label="Update"
                        confirmLabel="Recreate container"
                        disabled={busy}
                        onConfirm={() => onSandboxAction(s.id, 'recreate')}
                      />
                    </span>
                  ) : null}
                  <Btn
                    size="xs"
                    variant="outline"
                    disabled={busy || running || revoked}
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
      {sandboxes.some((s) => s.code) ? (
        <p className="osb-muted osb-sandbox-note">
          VS Code opens on this site's address. Only open it for sandboxes you trust.
        </p>
      ) : null}

      <VscodeProfileCard api={syncApi} />
      <GitProfileCard api={syncApi} />
    </Page>
  )
}
