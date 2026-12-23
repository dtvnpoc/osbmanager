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

export type Device = { user_code: string; name: string; location: string }
export type Sandbox = { id: string; name: string; status: string; client_id: string | null }
export type Project = { id: string; name: string; directory: string }
export type AddProjectResult = { project: Project } | { error: string }
export type Permission = { id: string; action: string; resources: string[] }

export type Delivery = 'steer' | 'queue'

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
  agent?: string | null
  model?: ModelRef | null
  cost?: number
  tokens?: TokenUsage
}

export type ToolStatus = 'streaming' | 'running' | 'completed' | 'error'

export type ToolCall = {
  id: string
  name: string
  status: ToolStatus
  title: string
  output: string
  error?: string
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

export type Catalog = {
  agents: { id: string; name: string; description?: string }[]
  models: CatalogModel[]
  defaultModel: { providerID: string; id: string } | null
  commands: { name: string; description?: string }[]
  skills: { id: string; name: string; description?: string }[]
  mcp: { name: string; title?: string; status: string; error?: string }[]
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

export type ManagerViewProps = {
  email: string
  clients: Client[]
  settings: Settings | null
  devices: Device[]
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
  approvalCode: string
  publicUrl: string
  onLogout: () => void
  onRefresh: () => void
  onSelectClient: (id: string) => void
  onSelectSession: (id: string) => void
  onCreateSession: (title: string, directory?: string) => void
  sessionQuery: string
  onSearchSessions: (query: string) => void
  nextCursor: string | null
  moreBusy: boolean
  onLoadMore: () => void
  /** Opens an existing folder, or creates it first when `create` is true. Never rejects. */
  onAddProject: (directory: string, create?: boolean) => Promise<AddProjectResult>
  /** Resolves to true when the prompt was accepted, so the composer only clears on success. */
  onPrompt: (text: string, delivery?: Delivery) => Promise<boolean>
  onAbort: () => void
  onPermission: (requestID: string, decision: 'once' | 'always' | 'reject') => void
  syncApi: SyncApi
  onSettings: (settings: Settings) => void
  onSync: (id: string) => void
  onRevoke: (id: string) => void
  onApprove: (code: string) => void
  onDeny: (code: string) => void
  onCreateSandbox: (name: string) => void
  onSandboxAction: (id: string, action: 'start' | 'stop' | 'delete') => void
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
  onFormReply: (formID: string, answer: FormAnswer) => Promise<boolean>
  onFormCancel: (formID: string) => Promise<boolean>
  onReload: () => Promise<boolean>
  /** Reports which page and project filter is shown, so GUI plugins can follow the route. */
  onNavigate?: (view: string, projectId: string) => void
}
