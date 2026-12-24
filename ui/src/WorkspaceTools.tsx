import { useState, useEffect, useCallback } from 'react'
import {
  LuFolderTree,
  LuPlug,
  LuClock,
  LuPlus,
  LuRefreshCw,
  LuTrash2,
  LuPlay,
  LuPause,
  LuCheck,
  LuX,
  LuTriangleAlert,
  LuTerminal,
  LuServer,
  LuZap
} from 'react-icons/lu'
import { Btn, Notice } from './ui'

const comparablePath = (path: string) => {
  const normalized = path.replaceAll('\\', '/').replace(/\/+$/, '')
  return /^[a-z]:|^\/\//i.test(normalized) ? normalized.toLowerCase() : normalized
}
import './workspace-tools.css'

export type WorkspaceToolsProps = {
  rpc?: (method: string, payload?: Record<string, unknown>) => Promise<{ status: number; data?: unknown; text?: string }>
  directory?: string
  projectID?: string
}

type Worktree = {
  directory: string
  strategy?: string
}

type McpServer = {
  name: string
  status: { status: string; error?: string }
  title?: string
}

type Automation = {
  id: string
  name: string
  status: 'active' | 'paused' | 'done'
  lastRunAt?: number
  runCount?: number
  action?: unknown
}

export function WorkspaceTools({ rpc, directory, projectID }: WorkspaceToolsProps) {
  const [activeTab, setActiveTab] = useState<'worktrees' | 'mcp' | 'automations'>('worktrees')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const [worktrees, setWorktrees] = useState<Worktree[]>([])
  const [mcpServers, setMcpServers] = useState<McpServer[]>([])
  const [automations, setAutomations] = useState<Automation[]>([])

  const [createWtOpen, setCreateWtOpen] = useState(false)
  const [newWtDir, setNewWtDir] = useState('')
  const [newWtBranch, setNewWtBranch] = useState('')
  const [removeWtTarget, setRemoveWtTarget] = useState<Worktree | null>(null)

  const [mcpTarget, setMcpTarget] = useState<{ name: string; action: 'connect' | 'disconnect' } | null>(null)
  const [autoTarget, setAutoTarget] = useState<{ id: string; action: 'run' | 'pause' | 'resume' | 'delete' } | null>(null)

  const callApi = useCallback(async (method: string, path: string, query?: Record<string, string>, body?: unknown) => {
    if (!rpc) throw new Error('RPC client not provided')
    const scopedQuery = directory && path.includes('/mcp')
      ? { ...query, 'location[directory]': directory }
      : query
    const res = await rpc('api.request', {
      method, path,
      ...(scopedQuery ? { query: scopedQuery } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(directory ? { directory } : {}),
    })
    if (res.status < 200 || res.status >= 300) {
      const errData = res.data as any
      throw new Error(errData?.message || errData?.error || `Request failed with status ${res.status}`)
    }
    return res.data
  }, [rpc, directory])

  const refreshAll = useCallback(async () => {
    if (!rpc) return
    setLoading(true)
    setError(null)
    try {
      const [wtRes, mcpRes, autoRes] = await Promise.all([
        projectID ? callApi('GET', '/api/worktree', { projectID }) : Promise.resolve([]),
        callApi('GET', '/api/mcp'),
        callApi('GET', '/api/experimental/automation', directory ? { directory } : undefined),
      ])
      setWorktrees(Array.isArray(wtRes) ? (wtRes as Worktree[]) : [])
      const mcpObj = mcpRes as { data?: McpServer[] }
      setMcpServers(mcpObj?.data || [])
      const autoObj = autoRes as { data?: Automation[] }
      setAutomations(autoObj?.data || [])
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load workspace tools')
    } finally {
      setLoading(false)
    }
  }, [rpc, callApi, projectID, directory])

  useEffect(() => {
    refreshAll()
  }, [refreshAll])

  const handleRefreshWorktrees = async () => {
    if (!projectID) {
      setError('Project ID required for worktree refresh')
      return
    }
    setLoading(true)
    setError(null)
    try {
      await callApi('POST', '/api/worktree/refresh', undefined, { projectID })
      setNotice('Worktrees reconciled successfully')
      await refreshAll()
    } catch (e: any) {
      setError(e?.message ?? 'Failed to refresh worktrees')
      setLoading(false)
    }
  }

  const handleCreateWorktree = async () => {
    if (!projectID) return
    setLoading(true)
    setError(null)
    try {
      await callApi('POST', '/api/worktree', undefined, {
        projectID,
        ...(newWtDir.trim() ? { directory: newWtDir.trim() } : {}),
        branch: newWtBranch.trim() || undefined
      })
      setNotice('Worktree created successfully')
      setCreateWtOpen(false)
      setNewWtDir('')
      setNewWtBranch('')
      await refreshAll()
    } catch (e: any) {
      setError(e?.message ?? 'Failed to create worktree')
      setLoading(false)
    }
  }

  const handleRemoveWorktree = async (wt: Worktree) => {
    if (!projectID) return
    setLoading(true)
    setError(null)
    try {
      await callApi('DELETE', '/api/worktree', undefined, {
        projectID,
        directory: wt.directory,
        force: false
      })
      setNotice('Worktree removed successfully')
      setRemoveWtTarget(null)
      await refreshAll()
    } catch (e: any) {
      setError(e?.message ?? 'Failed to remove worktree')
      setLoading(false)
    }
  }

  const handleMcpAction = async (name: string, action: 'connect' | 'disconnect') => {
    setLoading(true)
    setError(null)
    try {
      await callApi('POST', `/api/experimental/mcp/${encodeURIComponent(name)}/${action}`)
      setNotice(`MCP server ${name} ${action}ed`)
      setMcpTarget(null)
      await refreshAll()
    } catch (e: any) {
      setError(e?.message ?? `Failed to ${action} MCP server`)
      setLoading(false)
    }
  }

  const handleAutomationAction = async (id: string, action: 'run' | 'pause' | 'resume' | 'delete') => {
    setLoading(true)
    setError(null)
    try {
      if (action === 'delete') {
        await callApi('DELETE', `/api/experimental/automation/${encodeURIComponent(id)}`)
      } else {
        await callApi('POST', `/api/experimental/automation/${encodeURIComponent(id)}/${action}`)
      }
      setNotice(`Automation action '${action}' completed`)
      setAutoTarget(null)
      await refreshAll()
    } catch (e: any) {
      setError(e?.message ?? `Failed automation action '${action}'`)
      setLoading(false)
    }
  }

  return (
    <div className="osb-wt-root">
      <div className="osb-wt-header">
        <div className="osb-wt-title-row">
          <div className="osb-wt-actions">
            <Btn variant="outline" size="sm" icon={<LuRefreshCw size={14} />} loading={loading} onClick={refreshAll}>
              Refresh
            </Btn>
            {projectID && (
              <Btn variant="outline" size="sm" icon={<LuFolderTree size={14} />} loading={loading} onClick={handleRefreshWorktrees}>
                Reconcile Worktrees
              </Btn>
            )}
          </div>
        </div>

        <div className="osb-wt-tabs">
          <button type="button" className={`osb-wt-tab ${activeTab === 'worktrees' ? 'is-active' : ''}`} onClick={() => setActiveTab('worktrees')}>
            <LuFolderTree size={14} /> Worktrees <span className="osb-wt-badge-count">{worktrees.length}</span>
          </button>
          <button type="button" className={`osb-wt-tab ${activeTab === 'mcp' ? 'is-active' : ''}`} onClick={() => setActiveTab('mcp')}>
            <LuPlug size={14} /> MCP Servers <span className="osb-wt-badge-count">{mcpServers.length}</span>
          </button>
          <button type="button" className={`osb-wt-tab ${activeTab === 'automations' ? 'is-active' : ''}`} onClick={() => setActiveTab('automations')}>
            <LuClock size={14} /> Automations <span className="osb-wt-badge-count">{automations.length}</span>
          </button>
        </div>
      </div>

      {error ? <Notice tone="error">{error}</Notice> : null}
      {notice ? <Notice tone="success">{notice}</Notice> : null}

      <div className="osb-wt-content">
        {activeTab === 'worktrees' && (
          <div>
            <div className="osb-wt-section-header">
              <h3><LuFolderTree size={16} /> Git Worktrees</h3>
              <Btn variant="primary" size="sm" icon={<LuPlus size={14} />} disabled={!projectID || loading} onClick={() => setCreateWtOpen(true)}>New Worktree</Btn>
            </div>
            {worktrees.length === 0 ? (
              <div className="osb-wt-empty"><p>{loading ? 'Loading worktrees' : !projectID ? 'Choose a project to see worktrees.' : 'No worktrees found.'}</p></div>
            ) : (
              <div className="osb-wt-grid">
                {worktrees.map((wt) => {
                  const isRoot = !!directory && comparablePath(wt.directory) === comparablePath(directory)
                  return (
                  <div key={wt.directory} className="osb-wt-card">
                    <div className="osb-wt-card-top">
                      <div>
                        <h4 className="osb-wt-card-title"><LuTerminal size={14} /> {wt.directory}</h4>
                        <span className="osb-wt-card-sub">Strategy: {wt.strategy || 'standard'}</span>
                      </div>
                      {isRoot ? <span className="osb-wt-muted">Project root</span> : null}
                    </div>
                    <div className="osb-wt-card-footer">
                      {!isRoot ? <Btn variant="danger" size="xs" icon={<LuTrash2 size={12} />} onClick={() => setRemoveWtTarget(wt)}>Remove</Btn> : null}
                    </div>
                  </div>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {activeTab === 'mcp' && (
          <div>
            <div className="osb-wt-section-header">
              <h3><LuPlug size={16} /> MCP Servers</h3>
            </div>
            {mcpServers.length === 0 ? (
              <div className="osb-wt-empty"><p>{loading ? 'Loading MCP servers' : 'No MCP servers found.'}</p></div>
            ) : (
              <div className="osb-wt-grid">
                {mcpServers.map((s) => {
                  const connected = s.status?.status === 'connected'
                  return (
                    <div key={s.name} className={`osb-wt-card ${connected ? 'is-active' : ''}`}>
                      <div className="osb-wt-card-top">
                        <div>
                          <h4 className="osb-wt-card-title"><LuServer size={14} /> {s.title || s.name}</h4>
                          <span className="osb-wt-card-sub">Name: {s.name}</span>
                        </div>
                        <span className={`osb-wt-status-badge ${connected ? 'is-ok' : 'is-idle'}`}>
                          {connected ? <LuCheck size={12} /> : <LuX size={12} />}
                          {s.status?.status || 'unknown'}
                        </span>
                      </div>
                      {s.status?.error ? <span className="text-xs text-red-400">{s.status.error}</span> : null}
                      <div className="osb-wt-card-footer">
                        <span className="osb-wt-muted text-xs">Runtime status</span>
                        <Btn
                          variant={connected ? 'danger' : 'primary'}
                          size="xs"
                          icon={connected ? <LuX size={12} /> : <LuPlug size={12} />}
                          onClick={() => setMcpTarget({ name: s.name, action: connected ? 'disconnect' : 'connect' })}
                        >
                          {connected ? 'Disconnect' : 'Connect'}
                        </Btn>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {activeTab === 'automations' && (
          <div>
            <div className="osb-wt-section-header">
              <h3><LuClock size={16} /> Automations</h3>
            </div>
            {automations.length === 0 ? (
              <div className="osb-wt-empty"><p>{loading ? 'Loading automations' : 'No automations configured.'}</p></div>
            ) : (
              <div className="osb-wt-grid">
                {automations.map((a) => {
                  const active = a.status === 'active'
                  return (
                    <div key={a.id} className={`osb-wt-card ${active ? 'is-active' : ''}`}>
                      <div className="osb-wt-card-top">
                        <div>
                          <h4 className="osb-wt-card-title"><LuZap size={14} /> {a.name || a.id}</h4>
                          <span className="osb-wt-card-sub">ID: {a.id} • Runs: {a.runCount ?? 0}</span>
                        </div>
                        <span className={`osb-wt-status-badge ${active ? 'is-ok' : 'is-warn'}`}>{a.status}</span>
                      </div>
                      <div className="osb-wt-card-footer">
                        
                        <div className="flex gap-2">
                          <Btn variant="outline" size="xs" icon={<LuPlay size={12} />} onClick={() => setAutoTarget({ id: a.id, action: 'run' })}>Run</Btn>
                          <Btn variant="ghost" size="xs" icon={active ? <LuPause size={12} /> : <LuPlay size={12} />} onClick={() => setAutoTarget({ id: a.id, action: active ? 'pause' : 'resume' })}>
                            {active ? 'Pause' : 'Resume'}
                          </Btn>
                          <Btn variant="danger" size="xs" icon={<LuTrash2 size={12} />} onClick={() => setAutoTarget({ id: a.id, action: 'delete' })}>Delete</Btn>
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {createWtOpen && (
        <div className="osb-wt-modal-backdrop" onClick={() => setCreateWtOpen(false)}>
          <div className="osb-wt-modal" onClick={(e) => e.stopPropagation()}>
            <div className="osb-wt-modal-header">
              <h3>Create Git Worktree</h3>
              <Btn variant="ghost" size="xs" icon={<LuX size={16} />} onClick={() => setCreateWtOpen(false)} />
            </div>
            <div className="osb-wt-modal-body">
              <div className="flex flex-col gap-2">
                <label className="text-xs font-semibold text-zinc-300">Directory (optional)</label>
                <input
                  type="text"
                  className="osb-input px-3 py-2 rounded bg-zinc-900 border border-zinc-700 text-white text-sm"
                  placeholder="Use the OpenCode default"
                  value={newWtDir}
                  onChange={(e) => setNewWtDir(e.target.value)}
                  autoFocus
                />
              </div>
              <div className="flex flex-col gap-2">
                <label className="text-xs font-semibold text-zinc-300">Branch (optional)</label>
                <input
                  type="text"
                  className="osb-input px-3 py-2 rounded bg-zinc-900 border border-zinc-700 text-white text-sm"
                  placeholder="Generated by OpenCode"
                  value={newWtBranch}
                  onChange={(e) => setNewWtBranch(e.target.value)}
                />
              </div>
            </div>
            <div className="osb-wt-modal-footer">
              <Btn variant="ghost" size="sm" onClick={() => setCreateWtOpen(false)}>Cancel</Btn>
              <Btn variant="primary" size="sm" loading={loading} disabled={!projectID} onClick={handleCreateWorktree}>Create</Btn>
            </div>
          </div>
        </div>
      )}

      {removeWtTarget && (
        <div className="osb-wt-modal-backdrop" onClick={() => setRemoveWtTarget(null)}>
          <div className="osb-wt-modal" onClick={(e) => e.stopPropagation()}>
            <div className="osb-wt-modal-header">
              <h3>Confirm Worktree Removal</h3>
              <Btn variant="ghost" size="xs" icon={<LuX size={16} />} onClick={() => setRemoveWtTarget(null)} />
            </div>
            <div className="osb-wt-modal-body flex gap-3 items-center">
              <LuTriangleAlert size={24} className="text-red-400" />
              <p className="text-sm text-zinc-200">Remove worktree at <strong className="text-white">{removeWtTarget.directory}</strong>?</p>
            </div>
            <div className="osb-wt-modal-footer">
              <Btn variant="ghost" size="sm" onClick={() => setRemoveWtTarget(null)}>Cancel</Btn>
              <Btn variant="danger" size="sm" loading={loading} onClick={() => handleRemoveWorktree(removeWtTarget)}>Confirm & Remove</Btn>
            </div>
          </div>
        </div>
      )}

      {mcpTarget && (
        <div className="osb-wt-modal-backdrop" onClick={() => setMcpTarget(null)}>
          <div className="osb-wt-modal" onClick={(e) => e.stopPropagation()}>
            <div className="osb-wt-modal-header">
              <h3>Confirm MCP {mcpTarget.action}</h3>
              <Btn variant="ghost" size="xs" icon={<LuX size={16} />} onClick={() => setMcpTarget(null)} />
            </div>
            <div className="osb-wt-modal-body">
              <p className="text-sm text-zinc-300">Are you sure you want to {mcpTarget.action} MCP server <strong className="text-white">{mcpTarget.name}</strong>?</p>
            </div>
            <div className="osb-wt-modal-footer">
              <Btn variant="ghost" size="sm" onClick={() => setMcpTarget(null)}>Cancel</Btn>
              <Btn variant={mcpTarget.action === 'connect' ? 'primary' : 'danger'} size="sm" loading={loading} onClick={() => handleMcpAction(mcpTarget.name, mcpTarget.action)}>Confirm</Btn>
            </div>
          </div>
        </div>
      )}

      {autoTarget && (
        <div className="osb-wt-modal-backdrop" onClick={() => setAutoTarget(null)}>
          <div className="osb-wt-modal" onClick={(e) => e.stopPropagation()}>
            <div className="osb-wt-modal-header">
              <h3>Confirm Automation Action</h3>
              <Btn variant="ghost" size="xs" icon={<LuX size={16} />} onClick={() => setAutoTarget(null)} />
            </div>
            <div className="osb-wt-modal-body">
              <p className="text-sm text-zinc-300">Perform <strong className="text-white">{autoTarget.action}</strong> on automation <strong className="text-white">{autoTarget.id}</strong>?</p>
            </div>
            <div className="osb-wt-modal-footer">
              <Btn variant="ghost" size="sm" onClick={() => setAutoTarget(null)}>Cancel</Btn>
              <Btn variant="danger" size="sm" loading={loading} onClick={() => handleAutomationAction(autoTarget.id, autoTarget.action)}>Confirm</Btn>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
