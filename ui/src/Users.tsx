import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { LuChevronDown, LuUserPlus } from 'react-icons/lu'
import type { Client, Me, Sandbox, SyncApi } from './types'
import { Block, Btn, Check, ConfirmButton, Empty, ICON_SMALL, Notice, Page, Spinner, Tag } from './ui'
import { Select } from './Select'
import './users.css'

/** "all" or a list of ids, as the manager stores it (docs/users.md). */
type Scope = 'all' | string[]

type Permissions = {
  clients: Scope
  sandboxes: Scope
  sandbox_create: boolean
  connect: boolean
  settings: boolean
  apps: boolean
}

type User = {
  id: string
  email: string
  role: 'admin' | 'member'
  permissions: Permissions
  disabled: boolean
  created_at: number
}

const NO_PERMISSIONS: Permissions = {
  clients: [],
  sandboxes: [],
  sandbox_create: false,
  connect: false,
  settings: false,
  apps: false,
}

const AREAS: { key: 'sandbox_create' | 'connect' | 'settings' | 'apps'; label: string; hint: string }[] = [
  { key: 'sandbox_create', label: 'Create sandboxes', hint: 'They manage the sandboxes they create.' },
  { key: 'connect', label: 'Connect computers', hint: 'Setup codes and the sign-in page; those computers are theirs.' },
  { key: 'settings', label: 'Settings sync', hint: 'Shared config, skills and logins, pushed to the clients they reach.' },
  { key: 'apps', label: 'OpenCode apps', hint: 'Pair apps that see only their clients.' },
]

const ROLE_OPTIONS = [
  { value: 'member', label: 'Member', description: 'Only what you allow below' },
  { value: 'admin', label: 'Admin', description: 'Everything, including users' },
]

const MIN_PASSWORD = 12
const errorText = (caught: unknown) => (caught instanceof Error ? caught.message : 'Request failed')

/** Some or all of a list of clients or sandboxes. */
function ScopePicker({
  label,
  scope,
  items,
  onChange,
}: {
  label: string
  scope: Scope
  items: { id: string; name: string }[]
  onChange: (scope: Scope) => void
}) {
  const chosen = scope === 'all' ? [] : scope
  // Ids that are gone (revoked clients, deleted sandboxes) are kept until saved again.
  const known = new Set(items.map((i) => i.id))
  return (
    <div className="osb-user-scope">
      <div className="osb-user-scope-head">
        <span className="osb-user-scope-label">{label}</span>
        <Check checked={scope === 'all'} onChange={(all) => onChange(all ? 'all' : [])}>
          All, including new ones
        </Check>
      </div>
      {scope === 'all' ? null : items.length === 0 ? (
        <p className="osb-muted osb-user-small">None yet.</p>
      ) : (
        <div className="osb-user-scope-list">
          {items.map((item) => (
            <Check
              key={item.id}
              checked={chosen.includes(item.id)}
              onChange={(on) =>
                onChange(
                  on
                    ? [...chosen.filter((id) => known.has(id)), item.id]
                    : chosen.filter((id) => id !== item.id && known.has(id)),
                )
              }
            >
              <span className="osb-ellipsis">{item.name}</span>
            </Check>
          ))}
        </div>
      )}
    </div>
  )
}

function UserEditor({
  user,
  me,
  clients,
  sandboxes,
  api,
  onSaved,
  onRemoved,
}: {
  user: User
  me: Me | null
  clients: { id: string; name: string }[]
  sandboxes: { id: string; name: string }[]
  api: SyncApi
  onSaved: (user: User) => void
  onRemoved: (id: string) => void
}) {
  const [role, setRole] = useState(user.role)
  const [permissions, setPermissions] = useState<Permissions>({ ...NO_PERMISSIONS, ...user.permissions })
  const [password, setPassword] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const self = me?.id === user.id
  const dirty =
    role !== user.role ||
    JSON.stringify(permissions) !== JSON.stringify({ ...NO_PERMISSIONS, ...user.permissions }) ||
    password.length > 0

  const save = async (change: Partial<User> & { password?: string }) => {
    setSaving(true)
    setError('')
    try {
      const saved = await api<User>(`/api/users/${encodeURIComponent(user.id)}`, 'PATCH', change)
      onSaved(saved)
      setPassword('')
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="osb-user-editor">
      {error ? <Notice tone="error">{error}</Notice> : null}
      <div className="osb-user-row">
        <Select
          label="Role"
          value={role}
          options={ROLE_OPTIONS}
          onChange={(value) => setRole(value === 'admin' ? 'admin' : 'member')}
          width="11rem"
        />
        <input
          className="osb-input osb-user-password"
          type="password"
          autoComplete="new-password"
          placeholder={`New password (${MIN_PASSWORD}+ characters)`}
          aria-label="New password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </div>
      {role === 'member' ? (
        <>
          <div className="osb-user-areas">
            {AREAS.map((area) => (
              <Check
                key={area.key}
                checked={permissions[area.key]}
                title={area.hint}
                onChange={(on) => setPermissions((p) => ({ ...p, [area.key]: on }))}
              >
                {area.label}
              </Check>
            ))}
          </div>
          <ScopePicker
            label="Clients"
            scope={permissions.clients}
            items={clients}
            onChange={(clients) => setPermissions((p) => ({ ...p, clients }))}
          />
          <ScopePicker
            label="Sandboxes"
            scope={permissions.sandboxes}
            items={sandboxes}
            onChange={(sandboxes) => setPermissions((p) => ({ ...p, sandboxes }))}
          />
          <p className="osb-muted osb-user-small">
            Members also reach computers they connected and sandboxes they created.
          </p>
        </>
      ) : (
        <p className="osb-muted osb-user-small">Admins can do everything, including managing users.</p>
      )}
      <div className="osb-user-actions">
        <Btn
          variant="primary"
          size="xs"
          loading={saving}
          disabled={!dirty || (password.length > 0 && password.length < MIN_PASSWORD)}
          onClick={() =>
            void save({ role, permissions, ...(password ? { password } : {}) })
          }
        >
          Save
        </Btn>
        <Btn
          variant="outline"
          size="xs"
          disabled={saving || self}
          title={self ? 'You cannot disable yourself' : undefined}
          onClick={() => void save({ disabled: !user.disabled })}
        >
          {user.disabled ? 'Enable' : 'Disable'}
        </Btn>
        {self ? null : (
          <ConfirmButton
            label="Delete"
            confirmLabel="Yes, delete user"
            disabled={saving}
            onConfirm={() => {
              setSaving(true)
              api(`/api/users/${encodeURIComponent(user.id)}`, 'DELETE')
                .then(() => onRemoved(user.id))
                .catch((caught) => setError(errorText(caught)))
                .finally(() => setSaving(false))
            }}
          />
        )}
      </div>
    </div>
  )
}

function AddUser({ api, onAdded }: { api: SyncApi; onAdded: (user: User) => void }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [role, setRole] = useState<'admin' | 'member'>('member')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setSaving(true)
    setError('')
    try {
      const user = await api<User>('/api/users', 'POST', {
        email: email.trim(),
        password,
        role,
        permissions: NO_PERMISSIONS,
      })
      setEmail('')
      setPassword('')
      onAdded(user)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setSaving(false)
    }
  }
  return (
    <form className="osb-user-add" onSubmit={(e) => void submit(e)}>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <div className="osb-user-row">
        <input
          className="osb-input"
          type="email"
          autoComplete="off"
          placeholder="Email"
          aria-label="Email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <input
          className="osb-input"
          type="password"
          autoComplete="new-password"
          placeholder={`Password (${MIN_PASSWORD}+ characters)`}
          aria-label="Password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </div>
      <div className="osb-user-row">
        <Select
          label="Role"
          value={role}
          options={ROLE_OPTIONS}
          onChange={(value) => setRole(value === 'admin' ? 'admin' : 'member')}
          width="11rem"
        />
        <Btn
          type="submit"
          variant="primary"
          icon={<LuUserPlus {...ICON_SMALL} />}
          loading={saving}
          disabled={!email.trim() || password.length < MIN_PASSWORD}
        >
          Add user
        </Btn>
      </div>
      <p className="osb-muted osb-user-small">A new member reaches nothing until you allow it.</p>
    </form>
  )
}

/** Any user changes their own password; their other sign-ins end. */
export function ChangePassword({ api }: { api: SyncApi }) {
  const [current, setCurrent] = useState('')
  const [password, setPassword] = useState('')
  const [saving, setSaving] = useState(false)
  const [result, setResult] = useState<{ tone: 'error' | 'success'; text: string } | null>(null)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setSaving(true)
    setResult(null)
    try {
      await api('/api/me/password', 'PUT', { current, password })
      setCurrent('')
      setPassword('')
      setResult({ tone: 'success', text: 'Password changed. Other sign-ins were ended.' })
    } catch (caught) {
      setResult({ tone: 'error', text: errorText(caught) })
    } finally {
      setSaving(false)
    }
  }
  return (
    <form className="osb-user-add" onSubmit={(e) => void submit(e)}>
      {result ? <Notice tone={result.tone}>{result.text}</Notice> : null}
      <div className="osb-user-row">
        <input
          className="osb-input"
          type="password"
          autoComplete="current-password"
          placeholder="Current password"
          aria-label="Current password"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
        />
        <input
          className="osb-input"
          type="password"
          autoComplete="new-password"
          placeholder={`New password (${MIN_PASSWORD}+ characters)`}
          aria-label="New password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <Btn type="submit" variant="outline" loading={saving} disabled={!current || password.length < MIN_PASSWORD}>
          Change
        </Btn>
      </div>
    </form>
  )
}

export function UsersPage({
  api,
  me,
  clients,
  sandboxes,
}: {
  api: SyncApi
  me: Me | null
  clients: Client[]
  sandboxes: Sandbox[]
}) {
  const [users, setUsers] = useState<User[] | null>(null)
  const [error, setError] = useState('')
  const [open, setOpen] = useState('')

  const admin = !!me?.can.users
  const load = useCallback(() => {
    if (!admin) return
    api<User[]>('/api/users')
      .then((list) => {
        setUsers(list)
        setError('')
      })
      .catch((caught) => setError(errorText(caught)))
  }, [api, admin])
  useEffect(load, [load])

  if (!admin) {
    return (
      <Page title="Your account" hint={me?.email}>
        <Block title="Your password">
          <ChangePassword api={api} />
        </Block>
      </Page>
    )
  }

  const clientItems = clients
    .filter((c) => !sandboxes.some((s) => s.client_id === c.id))
    .map((c) => ({ id: c.id, name: c.name || c.id.slice(0, 8) }))
  const sandboxItems = sandboxes
    .filter((s) => s.status !== 'creating' && s.status !== 'failed')
    .map((s) => ({ id: s.id, name: s.name || s.id.slice(0, 8) }))

  return (
    <Page title="Users" hint="Who can sign in, and what each member can reach.">
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Block title="Add a user">
        <AddUser
          api={api}
          onAdded={(user) => {
            setUsers((list) => [...(list ?? []), user])
            setOpen(user.id)
          }}
        />
      </Block>
      <Block title="Users">
        {users === null ? (
          <Spinner />
        ) : users.length === 0 ? (
          <Empty>No users.</Empty>
        ) : (
          <ul className="osb-list osb-user-list">
            {users.map((user) => {
              const expanded = open === user.id
              return (
                <li key={user.id} className={'osb-item osb-user-item' + (user.disabled ? ' is-disabled' : '')}>
                  <button
                    type="button"
                    className="osb-user-head"
                    aria-expanded={expanded}
                    onClick={() => setOpen(expanded ? '' : user.id)}
                  >
                    <span className="osb-ellipsis osb-user-email">{user.email}</span>
                    {me?.id === user.id ? <Tag>you</Tag> : null}
                    <Tag tone={user.role === 'admin' ? 'warn' : 'neutral'}>{user.role}</Tag>
                    {user.disabled ? <Tag tone="bad">disabled</Tag> : null}
                    <LuChevronDown
                      {...ICON_SMALL}
                      className={'osb-ico osb-user-chev' + (expanded ? ' is-open' : '')}
                    />
                  </button>
                  {expanded ? (
                    <UserEditor
                      key={JSON.stringify(user)}
                      user={user}
                      me={me}
                      clients={clientItems}
                      sandboxes={sandboxItems}
                      api={api}
                      onSaved={(saved) => setUsers((list) => (list ?? []).map((u) => (u.id === saved.id ? saved : u)))}
                      onRemoved={(id) => {
                        setUsers((list) => (list ?? []).filter((u) => u.id !== id))
                        setOpen('')
                      }}
                    />
                  ) : null}
                </li>
              )
            })}
          </ul>
        )}
      </Block>
      <Block title="Your password">
        <ChangePassword api={api} />
      </Block>
    </Page>
  )
}
