/* Shared types for the manager UI. views.tsx re-exports the ones App.tsx needs. */

export type Client = {
  id: string
  name: string
  location: string
  online: boolean
  applied_revision: number | null
  sync_error: string | null
  sync: boolean | null
  sync_auth: boolean
  plugin_version: string | null
  compression: string | null
  conflicts: FileStamp[]
  synced_at: number | null
  /** The signed-in user may revoke it (admins, or the member who connected it). */
  can_revoke?: boolean
}

export type FileStamp = { path: string; sha256: string; size: number }
export type SettingsFile = FileStamp & { binary: boolean }
export type Credential = {
  id: string
  integration_id: string
  integration_name: string | null
  label: string
  active: boolean
  kind: string
  updated_at: number
  source: string
}
export type Profile = { defaults: string[]; custom: string[] }
export type Skill = {
  id: string
  repo: string
  ref: string
  commit: string
  path: string
  description: string | null
  size: number
  files: SettingsFile[]
}
export type SyncApi = <T>(
  path: string,
  method?: import('./api').Method,
  body?: unknown,
) => Promise<T>

/** A setting for every computer (`default`) with exceptions by computer name. */
export type Rule<T> = { default: T; computers: Record<string, T> }
export type McpState = 'on' | 'off' | 'hidden'
export type Access = {
  mcp: Record<string, Rule<McpState>>
  sources: Record<string, Rule<boolean>>
  skills: Record<string, Rule<boolean>>
}

export type Settings = {
  revision: number
  files: SettingsFile[]
  logins: Credential[]
  profile: Profile
  groups: { id: string; label: string; patterns: string[] }[]
  skills: Skill[]
  access: Access
  created_at: number | null
  source: string
  message: string
}

export type Delivery = 'steer' | 'queue'

export type Sandbox = {
  id: string
  name: string
  /** `creating` and `failed` come from the manager; the rest are Docker container states. */
  status: string
  client_id: string | null
  /** Why creation, or an update of an existing sandbox, failed. */
  error?: string
  /** The container has VS Code (Microsoft VS Code Server), reachable at /sandbox/<id>/code/. */
  code?: boolean
  /** Its VS Code follows the shared VS Code profile (settings sync). */
  vscode_sync?: boolean
  /** Docker-in-Docker: privileged, with its own Docker data (never the host's Docker). */
  docker?: boolean
}

export type SandboxAction =
  | 'start'
  | 'stop'
  | 'delete'
  | 'recreate'
  | 'code'
  | 'sync-on'
  | 'sync-off'
  | 'docker-on'
  | 'docker-off'
export type Project = { id: string; name: string; directory: string }
export type AddProjectResult = { project: Project } | { error: string }
export type Permission = {
  id: string
  /** Who asked: the open session or one of its subagents (plugin 0.2.119+). */
  sessionID?: string
  action: string
  resources: string[]
  message?: string
}

export type InboxItem = {
  id: string
  type: 'user' | 'synthetic' | 'compaction' | 'move'
  delivery: Delivery
  text?: string
  created: number
}

export type McpServerStatus = {
  name: string
  title?: string
  status: string
  error?: string
}

export type PromptAttachment = {
  files?: { path: string; start: number; end: number }[]
  agents?: { name: string; start: number; end: number }[]
  skills?: { id: string; start: number; end: number }[]
}

export type ModelRef = { providerID: string; id: string; variant?: string }

export type TokenUsage = {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

/** Fields after `directory` are optional so an older plugin that only sends id/title still works. */
export type Session = {
  id: string
  title: string
  directory?: string
  updated?: number
  busy?: boolean
}

export type SessionInfo = Session & {
  idleAt?: number
  viewedAt?: number
  agent?: string | null
  model?: ModelRef | null
  cost?: number
  tokens?: TokenUsage
  /** Server-side auto-approve for this session tree (plugin 0.2.119+). */
  autoApprove?: boolean
}

export type ToolStatus = 'streaming' | 'running' | 'completed' | 'error'

export type ToolCall = {
  id: string
  name: string
  status: ToolStatus
  title: string
  output: string
  error?: string
  input?: Record<string, string | number | boolean>
  diff?: string
  exit?: number
  /** Shell ID when a shell tool was moved to the background and may still be running. */
  background?: string
}

export type MessageRole =
  'user' | 'assistant' | 'synthetic' | 'system' | 'shell' | 'skill' | 'compaction'

export type Message = {
  id: string
  role: MessageRole | string
  time?: number
  text: string
  reasoning?: string
  tools?: ToolCall[]
  agent?: string
  /** "providerID/modelID" */
  model?: string
  error?: string
  pending?: boolean
  /** Built from live events; replaced by the next snapshot. */
  streaming?: boolean
  /** A steer message waiting to join the running reply (not sent to the model yet). */
  delivery?: Delivery
  /** Files sent with a user message, in order (plugin 0.2.108+). The text still ends with `\n[file: NAME]` lines. */
  files?: { name: string; mime: string }[]
}

/** A file sent with a prompt. `data` is base64 without the data: prefix. */
/** `start`/`end`: the `@name` token for this file in the prompt text, when there is one. */
export type Attachment = { name: string; mime: string; data: string; start?: number; end?: number }

export type PromptExtra = PromptAttachment & { attachments?: Attachment[] }

/** One file in a diff. `more` means the patch was cut. */
export type FileDiff = {
  file: string
  status?: string
  additions: number
  deletions: number
  patch?: string
  more?: boolean
}

export type FsEntry = { name: string; path: string; type: 'file' | 'directory' }
export type FsFile = {
  path: string
  size: number
  binary: boolean
  text?: string
  truncated?: boolean
}

/** Live state of one session from the status feed. */
export type SessionLive = {
  state: 'busy' | 'idle' | 'failed' | 'interrupted'
  needs: number
}

export type FormFieldType = 'string' | 'number' | 'integer' | 'boolean' | 'multiselect' | 'external'

export type FormField = {
  key: string
  type: FormFieldType
  title?: string
  description?: string
  required?: boolean
  placeholder?: string
  options?: { value: string; label: string; description?: string }[]
  /** Options are suggestions; a typed answer is allowed too. */
  custom?: boolean
  default?: string | number | boolean | string[]
}

export type PendingForm = { id: string; title: string; fields: FormField[] }

export type FormValue = string | number | boolean | string[]
export type FormAnswer = Record<string, FormValue>

export type CatalogModel = {
  providerID: string
  id: string
  name: string
  variants: string[]
}

export type CatalogAgent = {
  id: string
  name: string
  description?: string
}

export type CatalogSkill = {
  id: string
  name: string
  description?: string
}

export type CatalogMcpServer = {
  name: string
  title?: string
  status: string
  error?: string
}

export type Catalog = {
  agents: CatalogAgent[]
  models: CatalogModel[]
  defaultModel: { providerID: string; id: string } | null
  commands: { name: string; description?: string }[]
  skills: CatalogSkill[]
  subagents?: { name: string; description?: string }[]
  mcp: CatalogMcpServer[]
}

export type SetupViewProps = {
  busy: boolean
  error: string
  onSetup: (email: string, password: string, bootstrap: string) => void
}

export type LoginViewProps = {
  busy: boolean
  error: string
  onLogin: (email: string, password: string) => void
}

/** What the signed-in user may do; the server checks every request too. */
export type Capabilities = {
  users: boolean
  settings: boolean
  connect: boolean
  apps: boolean
  sandbox_create: boolean
  sandbox_admin: boolean
  webhooks: boolean
  all_clients: boolean
}

export type Me = { id: string; email: string; role: 'admin' | 'member'; can: Capabilities }

export const NO_CAPABILITIES: Capabilities = {
  users: false,
  settings: false,
  connect: false,
  apps: false,
  sandbox_create: false,
  sandbox_admin: false,
  webhooks: false,
  all_clients: false,
}

/** A list that loads: skeleton while 'loading', inline Retry on 'error'. */
export type ListLoad = { state: 'loading' } | { state: 'ready' } | { state: 'error'; error: string }

export type ManagerViewProps = {
  terminalToken?: string
  email: string
  /** The manager's build from /api/setup, e.g. `0.2.0+16bb746`. */
  serverVersion?: string
  /** The open session's transcript has not arrived yet (show a skeleton, not "No messages"). */
  messagesLoading?: boolean
  /** The selected computer's session list: loading until the first answer. */
  sessionsLoad?: ListLoad
  /** A later refetch of the session list is running. */
  sessionsRefreshing?: boolean
  onRetrySessions?: () => void
  /** The computers list. */
  clientsLoad?: ListLoad
  onRetryClients?: () => void
  /** The signed-in user; null while loading. */
  me: Me | null
  clients: Client[]
  settings: Settings | null
  sessions: Session[]
  messages: Message[]
  sandboxes: Sandbox[]
  projects: Project[]
  permissions: Permission[]
  forms: PendingForm[]
  catalog: Catalog | null
  sessionInfo: SessionInfo | null
  selectedClient: string
  selectedSession: string
  busy: boolean
  error: string
  notice: string
  /** Closes the error notice. */
  onDismissError?: () => void
  publicUrl: string
  onLogout: () => void
  onRefresh: () => void
  onSelectClient: (id: string) => void
  onSelectSession: (id: string) => void
  /**
   * Creates a session on first send, then prompts it. `sent` is false when the prompt
   * failed, so the composer keeps the text; `id` is null when nothing was created.
   */
  onCreateAndPrompt: (
    directory: string | undefined,
    text: string,
    extra?: PromptExtra,
  ) => Promise<{ id: string | null; sent: boolean }>
  sessionQuery: string
  onSearchSessions: (query: string) => void
  nextCursor: string | null
  moreBusy: boolean
  onLoadMore: () => void
  /** Opens an existing folder, or creates it first when `create` is true. Never rejects. */
  onAddProject: (directory: string, create?: boolean) => Promise<AddProjectResult>
  /** Resolves to true when the prompt was accepted, so the composer only clears on success. */
  onPrompt: (text: string, delivery?: Delivery, extra?: PromptExtra) => Promise<boolean>
  /** Stops the run; with resume it goes on with waiting steering messages (plugin 0.2.123+). */
  /** Resolves when the stop request finished (the Stop button spins until then). */
  onAbort: (resume?: boolean) => void | Promise<void>
  /** Resolves when the answer went through (the card's buttons spin until then). */
  onPermission: (
    requestID: string,
    decision: 'once' | 'always' | 'reject',
  ) => void | Promise<void | boolean>
  syncApi: SyncApi
  onSettings: (settings: Settings) => void
  onSync: (id: string) => void
  onRevoke: (id: string) => void
  onCreateSandbox: (name: string) => void
  onSandboxAction: (id: string, action: SandboxAction) => void
  /** Runs a server command (init, review, goal, automation, custom). */
  onCommand: (name: string, text: string) => Promise<boolean>
  /** One-shot answer that never enters the transcript. Rejects on failure. */
  onBtw: (text: string) => Promise<{ text: string; cost: number }>
  onCompact: () => Promise<boolean>
  /** Without a title the client generates one. */
  onRename: (title?: string) => Promise<boolean>
  onAgent: (agent: string) => Promise<boolean>
  onModel: (providerID: string, modelID: string, variant?: string) => Promise<boolean>
  onMove: (directory: string) => Promise<boolean>
  onExport: () => Promise<boolean>
  onDelete: () => Promise<boolean>
  onArchive?: () => Promise<boolean>
  /** Turns server-side auto-approve on or off for the open session and its subagents. */
  onAutoApprove?: (on: boolean) => Promise<boolean>
  /** Moves the running reply's tools to the background so the session can take new prompts. */
  onBackground?: () => Promise<boolean>
  onSessionRestored?: () => void
  /** Imports an export file (any size with plugin 0.2.120+) or a parsed export into `directory`. */
  onImportSession?: (
    source: File | Record<string, unknown>,
    directory: string,
    onProgress?: (done: number, total: number) => void,
  ) => Promise<void>
  /** Largest export file the selected client accepts, or null for no limit. */
  importLimit?: number | null
  /* ----- any session, by id (right-click / hold menu); each resolves to true on success ----- */
  onSessionDelete?: (clientId: string, sessionID: string) => Promise<boolean>
  onSessionArchive?: (clientId: string, sessionID: string) => Promise<boolean>
  /** Same client, another project folder (`sessions.move`). */
  onSessionMove?: (clientId: string, sessionID: string, directory: string) => Promise<boolean>
  /**
   * Another client: export (with child sessions), import there, then delete the original.
   * Resolves to the new session's id on the target. Rejects with a readable message.
   */
  onSessionTransfer?: (
    from: string,
    sessionID: string,
    to: string,
    directory: string,
    onProgress?: (progress: {
      step: 'list' | 'export' | 'import' | 'delete'
      done: number
      total: number
    }) => void,
  ) => Promise<string>
  /** A client's projects, for picking where a moved session goes. */
  onClientProjects?: (clientId: string) => Promise<Project[]>
  /** RPC on any client (folder browser when moving a session, `fs.dirs`). */
  onClientRpc?: <T>(
    clientId: string,
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<T>
  onFormReply: (formID: string, answer: FormAnswer) => Promise<boolean>
  onFormCancel: (formID: string) => Promise<boolean>
  onReload: () => Promise<boolean>
  onFilesFind?: (query: string) => Promise<{ path: string; type: 'file' | 'directory' }[]>
  onInboxList?: () => Promise<InboxItem[]>
  onInboxUpdate?: (inboxID: string, delivery: Delivery) => Promise<boolean>
  onInboxCancel?: (inboxID: string) => Promise<boolean>
  onMcpList?: () => Promise<McpServerStatus[]>
  onMcpConnect?: (name: string) => Promise<boolean>
  onMcpDisconnect?: (name: string) => Promise<boolean>
  /** Reports which page and project filter is shown, so GUI plugins can follow the route. */
  onNavigate?: (view: string, projectId: string) => void

  /* ----- live updates (plugin 0.2.8+) ----- */
  /** Status feed for the selected client, by session id. Empty when not live. */
  sessionStatus?: Record<string, import('./live').StatusEntry>
  liveConnection?: import('./live').Connection
  /** Live socket up and the selected client sends events. */
  liveCapable?: boolean
  /** Changes when inbox or MCP state changed on the open session. */
  liveTick?: number
  /** Refetches the selected client's catalog when the last fetch is older than `maxAgeMs` (default 10 s). */
  onRefreshCatalog?: (maxAgeMs?: number) => void
  /** RPC on the selected client (used by the changes/files panel). */
  clientRpc?: <T>(method: string, params?: Record<string, unknown>) => Promise<T>
  onShell?: (command: string) => Promise<boolean>
  onRevert?: (messageID: string) => Promise<boolean>
  onRevertCommit?: () => Promise<boolean>
  onRevertClear?: () => Promise<boolean>
  /** Resolves to the new session id, or null on failure. */
  onFork?: (messageID?: string) => Promise<string | null>
}
