import './api-console.css'
import { useState, useEffect, useMemo, useRef, type FormEvent } from 'react'
import {
  LuSearch,
  LuSend,
  LuClock,
  LuChevronRight,
  LuChevronDown,
  LuTrash2,
  LuRotateCcw,
  LuCheck,
  LuCopy,
  LuExternalLink,
  LuFolder,
  LuShieldAlert,
  LuTerminal,
  LuCode,
  LuSlidersHorizontal,
  LuList,
  LuPlay,
} from 'react-icons/lu'
import { ICON, ICON_SMALL, Btn, Notice, Spinner } from './ui'

export interface OpenApiParameter {
  name: string
  in: 'path' | 'query' | 'header' | 'cookie'
  required?: boolean
  description?: string
  schema?: {
    type?: string
    default?: unknown
    enum?: string[]
    items?: { type?: string; $ref?: string }
    $ref?: string
  }
}

export interface OpenApiRequestBody {
  description?: string
  content?: {
    'application/json'?: {
      schema?: {
        type?: string
        properties?: Record<string, any>
        required?: string[]
        $ref?: string
      }
    }
  }
}

export interface OpenApiOperation {
  operationId?: string
  summary?: string
  description?: string
  tags?: string[]
  parameters?: OpenApiParameter[]
  requestBody?: OpenApiRequestBody
  responses?: Record<string, { description?: string; content?: Record<string, { schema?: any }> }>
}

export interface OpenApi {
  openapi?: string
  info?: { title?: string; version?: string }
  paths?: Record<string, Record<string, OpenApiOperation>>
  components?: {
    schemas?: Record<string, any>
  }
}

export interface ApiConsoleProps {
  call: (req: {
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
    path: string
    query?: Record<string, string | string[]>
    body?: unknown
    directory?: string
  }) => Promise<{
    status: number
    data?: unknown
    text?: string
    base64?: string
    mime?: string
    truncated?: boolean
  }>
  spec: () => Promise<OpenApi>
  online: boolean
  onOpenEvents?: () => void
  directories: { name: string; directory: string }[]
}

interface RequestHistoryItem {
  id: string
  timestamp: number
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: string
  query: Record<string, string | string[]>
  bodyText: string
  directory?: string
  status?: number
  durationMs?: number
}

const HISTORY_KEY = 'osb_api_history'
const MAX_HISTORY = 20

function methodBadgeClass(method: string) {
  switch (method.toUpperCase()) {
    case 'GET':
      return 'osb-api-badge osb-api-get'
    case 'POST':
      return 'osb-api-badge osb-api-post'
    case 'PUT':
      return 'osb-api-badge osb-api-put'
    case 'PATCH':
      return 'osb-api-badge osb-api-patch'
    case 'DELETE':
      return 'osb-api-badge osb-api-delete'
    default:
      return 'osb-api-badge'
  }
}

/** Check if path/operation should be hidden or placed in live connection group */
function shouldHideOrRestrict(path: string, op: OpenApiOperation): { hidden: boolean; restricted: boolean; reason?: string } {
  const p = path.toLowerCase()
  if (p.startsWith('/api/pair') || p.startsWith('/auth/') || p.startsWith('/api/debug/') || p.startsWith('/api/rpc/osbplugin')) {
    return { hidden: true, restricted: false, reason: 'Pairing or debug endpoint excluded' }
  }
  if (/\/session\/[^/]+\/log$/.test(p)) {
    return { hidden: false, restricted: true, reason: 'Open Session menu ? Session log in chat' }
  }
  if (/^\/api\/pty\/[^/]+\/connect$/.test(p)) {
    return { hidden: false, restricted: true, reason: 'Open Terminal in the chat header' }
  }
  if (/^\/api\/experimental\/persistent-pty\/[^/]+\/connect$/.test(p)) {
    return { hidden: false, restricted: true, reason: 'Open Terminal ? Persistent in a chat session' }
  }
  if (p === '/api/experimental/browser/tunnel') {
    return { hidden: false, restricted: true, reason: 'Requires an authenticated native OpenCode browser attachment' }
  }
  if (p === '/api/experimental/voice/session') {
    return { hidden: false, restricted: true, reason: 'Voice setup can return provider credentials and is not available through API passthrough' }
  }
  if (p === '/api/event') {
    return { hidden: false, restricted: true, reason: 'Open Live events for the raw all-location stream' }
  }
  const okResp = op.responses?.['200'] || op.responses?.['201'] || op.responses?.['2xx']
  if (okResp && okResp.content) {
    const mimeTypes = Object.keys(okResp.content)
    if (mimeTypes.some((m) => m.includes('text/event-stream'))) {
      return { hidden: false, restricted: true, reason: 'Event stream (SSE) endpoint' }
    }
  }
  return { hidden: false, restricted: false }
}

export function ApiConsolePage({ call, spec, online, directories, onOpenEvents }: ApiConsoleProps) {
  const [openapi, setOpenapi] = useState<OpenApi | null>(null)
  const [loadingSpec, setLoadingSpec] = useState(true)
  const [specError, setSpecError] = useState('')
  const [activeTab, setActiveTab] = useState<'console' | 'history'>('console')
  const [search, setSearch] = useState('')

  // Selected operation state
  const [selectedOpKey, setSelectedOpKey] = useState<string>('') // e.g. "GET /api/sessions"
  const [pathParams, setPathParams] = useState<Record<string, string>>({})
  const [queryParams, setQueryParams] = useState<Record<string, string>>({})
  const [selectedDirectory, setSelectedDirectory] = useState<string>('')
  const [requestBodyText, setRequestBodyText] = useState<string>('')
  const [bodyError, setBodyError] = useState<string>('')

  // Execution state
  const [executing, setExecuting] = useState(false)
  const [responseResult, setResponseResult] = useState<{
    status: number
    data?: unknown
    text?: string
    base64?: string
    mime?: string
    truncated?: boolean
    durationMs?: number
  } | null>(null)
  const [responseTab, setResponseTab] = useState<'pretty' | 'raw' | 'headers'>('pretty')
  const [copiedResponse, setCopiedResponse] = useState(false)

  // History state
  // Request bodies and query parameters can contain credentials. Keep history in memory.
  const [history, setHistory] = useState<RequestHistoryItem[]>([])

  // Collapsed tags / restricted group
  const [collapsedTags, setCollapsedTags] = useState<Record<string, boolean>>({})
  const [restrictedOpen, setRestrictedOpen] = useState(false)

  // Load OpenAPI spec on mount
  useEffect(() => {
    if (!online) {
      setLoadingSpec(false)
      return
    }
    let active = true
    setLoadingSpec(true)
    setSpecError('')
    spec()
      .then((data) => {
        if (active) {
          setOpenapi(data)
          setLoadingSpec(false)
        }
      })
      .catch((err) => {
        if (active) {
          setSpecError(err instanceof Error ? err.message : String(err))
          setLoadingSpec(false)
        }
      })
    return () => {
      active = false
    }
  }, [spec, online])

  useEffect(() => {
    try { localStorage.removeItem(HISTORY_KEY) } catch { /* unavailable storage */ }
  }, [])

  // Resolve schema $ref helper
  const resolveSchema = (schema: any, depth = 0): any => {
    if (depth >= 20) return {}
    if (!schema) return {}
    if (schema.$ref && openapi?.components?.schemas) {
      const refPath = schema.$ref.replace('#/components/schemas/', '')
      const resolved = openapi.components.schemas[refPath]
      if (resolved) return resolveSchema(resolved, depth + 1)
    }
    if (schema.type === 'array' && schema.items) {
      return { ...schema, items: resolveSchema(schema.items, depth + 1) }
    }
    if (schema.properties) {
      const props: Record<string, any> = {}
      for (const [k, v] of Object.entries(schema.properties)) {
        props[k] = resolveSchema(v, depth + 1)
      }
      return { ...schema, properties: props }
    }
    return schema
  }

  // Generate skeleton JSON from request body schema
  const generateSkeleton = (schema: any): any => {
    const resolved = resolveSchema(schema)
    if (!resolved) return {}
    if (resolved.type === 'object' || resolved.properties) {
      const obj: Record<string, any> = {}
      const props = resolved.properties || {}
      const required = new Set(resolved.required || [])
      // Include required properties by default, plus some common optional ones if desirable
      for (const [key, propSchema] of Object.entries(props)) {
        const sub = resolveSchema(propSchema)
        if (required.has(key) || Object.keys(props).length <= 5) {
          obj[key] = getDefaultValueForSchema(sub)
        }
      }
      return obj
    }
    if (resolved.type === 'array') {
      return [getDefaultValueForSchema(resolved.items)]
    }
    return getDefaultValueForSchema(resolved)
  }

  const getDefaultValueForSchema = (schema: any): any => {
    const sub = resolveSchema(schema)
    if (!sub) return ''
    if (sub.default !== undefined) return sub.default
    if (sub.enum && Array.isArray(sub.enum) && sub.enum.length > 0) return sub.enum[0]
    switch (sub.type) {
      case 'string':
        return sub.format === 'date-time' ? new Date().toISOString() : ''
      case 'integer':
      case 'number':
        return 0
      case 'boolean':
        return false
      case 'array':
        return []
      case 'object':
        return {}
      default:
        return ''
    }
  }

  // Flatten all operations from OpenAPI spec
  const allOperations = useMemo(() => {
    if (!openapi?.paths) return []
    const list: Array<{
      key: string
      method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
      path: string
      operation: OpenApiOperation
      tag: string
      hidden: boolean
      restricted: boolean
      reason?: string
    }> = []

    for (const [path, pathItem] of Object.entries(openapi.paths)) {
      for (const [methodKey, opObj] of Object.entries(pathItem)) {
        const method = methodKey.toUpperCase() as any
        if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) continue
        const operation = opObj as OpenApiOperation
        const tags = operation.tags && operation.tags.length > 0 ? operation.tags : ['default']
        const tag = tags[0]
        const check = shouldHideOrRestrict(path, operation)
        list.push({
          key: `${method} ${path}`,
          method,
          path,
          operation,
          tag,
          hidden: check.hidden,
          restricted: check.restricted,
          reason: check.reason,
        })
      }
    }
    return list
  }, [openapi])

  // Filtered operations for display
  const filteredOperations = useMemo(() => {
    const q = search.trim().toLowerCase()
    return allOperations.filter((item) => {
      if (item.hidden) return false
      if (!q) return true
      const text = `${item.method} ${item.path} ${item.operation.summary || ''} ${item.operation.description || ''} ${item.tag}`.toLowerCase()
      return text.includes(q)
    })
  }, [allOperations, search])

  // Group by tag
  const groupedOperations = useMemo(() => {
    const groups: Record<string, typeof filteredOperations> = {}
    const restrictedList: typeof filteredOperations = []

    for (const item of filteredOperations) {
      if (item.restricted) {
        restrictedList.push(item)
        continue
      }
      if (!groups[item.tag]) groups[item.tag] = []
      groups[item.tag].push(item)
    }
    return { groups, restrictedList }
  }, [filteredOperations])

  // Select first operation by default if none selected
  useEffect(() => {
    if (!selectedOpKey && allOperations.length > 0) {
      const firstActive = allOperations.find((op) => !op.hidden && !op.restricted) || allOperations.find((op) => !op.hidden)
      if (firstActive) {
        handleSelectOperation(firstActive.key)
      }
    }
  }, [allOperations, selectedOpKey])

  const handleSelectOperation = (opKey: string) => {
    setSelectedOpKey(opKey)
    setResponseResult(null)
    setBodyError('')

    const found = allOperations.find((o) => o.key === opKey)
    if (!found) return

    // Initialize path params
    const initialPathParams: Record<string, string> = {}
    const initialQueryParams: Record<string, string> = {}

    if (found.operation.parameters) {
      for (const param of found.operation.parameters) {
        const defVal = param.schema?.default !== undefined ? String(param.schema.default) : ''
        if (param.in === 'path') {
          initialPathParams[param.name] = defVal
        } else if (param.in === 'query') {
          initialQueryParams[param.name] = defVal
        }
      }
    }
    setPathParams(initialPathParams)
    setQueryParams(initialQueryParams)

    // Initialize the request body from the operation schema
    if (found.operation.requestBody) {
      const jsonContent = found.operation.requestBody.content?.['application/json']
      if (jsonContent?.schema) {
        const skeleton = generateSkeleton(jsonContent.schema)
        setRequestBodyText(JSON.stringify(skeleton, null, 2))
      } else {
        setRequestBodyText('{}')
      }
    } else {
      setRequestBodyText('')
    }
  }

  const currentSelectedOp = useMemo(() => {
    return allOperations.find((o) => o.key === selectedOpKey)
  }, [allOperations, selectedOpKey])

  // Execute request
  const handleExecute = async () => {
    if (!online || !currentSelectedOp || currentSelectedOp.restricted) return

    // Validate JSON body if present
    let parsedBody: unknown = undefined
    if (currentSelectedOp.operation.requestBody && requestBodyText.trim()) {
      try {
        parsedBody = JSON.parse(requestBodyText)
        setBodyError('')
      } catch (err) {
        setBodyError(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`)
        return
      }
    }

    // Construct final path by replacing path params
    let finalPath = currentSelectedOp.path
    for (const [k, v] of Object.entries(pathParams)) {
      finalPath = finalPath.replace(new RegExp(`\\{${k}\\}`, 'g'), encodeURIComponent(v))
    }

    // Construct query parameters
    const finalQuery: Record<string, string | string[]> = {}
    for (const [k, v] of Object.entries(queryParams)) {
      if (v !== undefined && v !== '') {
        // If comma separated array or normal string
        if (v.includes(',')) {
          finalQuery[k] = v.split(',').map((s) => s.trim()).filter(Boolean)
        } else {
          finalQuery[k] = v
        }
      }
    }

    setExecuting(true)
    const startTime = performance.now()

    try {
      const res = await call({
        method: currentSelectedOp.method,
        path: finalPath,
        query: Object.keys(finalQuery).length > 0 ? finalQuery : undefined,
        body: parsedBody,
        directory: selectedDirectory || undefined,
      })
      const durationMs = Math.round(performance.now() - startTime)
      const resultObj = { ...res, durationMs }
      setResponseResult(resultObj)

      // Add to history
      const historyItem: RequestHistoryItem = {
        id: Math.random().toString(36).substring(2, 9),
        timestamp: Date.now(),
        method: currentSelectedOp.method,
        path: finalPath,
        query: finalQuery,
        bodyText: requestBodyText,
        directory: selectedDirectory || undefined,
        status: res.status,
        durationMs,
      }
      setHistory((prev) => [historyItem, ...prev.filter((h) => h.path !== finalPath || h.method !== currentSelectedOp.method)].slice(0, MAX_HISTORY))
    } catch (err: any) {
      const durationMs = Math.round(performance.now() - startTime)
      const errRes = {
        status: err?.status || 500,
        text: err?.message || String(err),
        durationMs,
      }
      setResponseResult(errRes)
    } finally {
      setExecuting(false)
    }
  }

  // Replay history item
  const handleReplayHistory = (item: RequestHistoryItem) => {
    // Find matching operation
    const op = allOperations.find((o) => o.method === item.method && o.path === item.path)
    if (op) {
      setSelectedOpKey(op.key)
    } else {
      // Create virtual/fallback selection
      setSelectedOpKey(`${item.method} ${item.path}`)
    }
    setSelectedDirectory(item.directory || '')
    setRequestBodyText(item.bodyText || '')
    setQueryParams(
      Object.fromEntries(
        Object.entries(item.query || {}).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : String(v)])
      )
    )
    setActiveTab('console')
  }

  return (
    <div className="osb-api-console-root">
      {/* Top Header / Navigation Tabs */}
      <div className="osb-api-header">
        <div className="osb-api-title-area">
          <div className="osb-api-logo-badge">
            <LuCode size={18} />
          </div>
          <div>
            <h2 className="osb-api-title">OpenCode API Console</h2>
            <p className="osb-api-subtitle">
              Run HTTP operations on the selected OpenCode client.
            </p>
          </div>
        </div>
        <div className="osb-api-header-actions">
          {onOpenEvents ? <Btn size="xs" variant="outline" onClick={onOpenEvents}>Live events</Btn> : null}
          <div className="osb-api-status-pill">
            <span className={`osb-api-status-dot ${online ? 'online' : 'offline'}`} />
            <span>{online ? 'Backend Online' : 'Offline / Reconnecting'}</span>
          </div>
          <div className="osb-api-tab-bar">
            <button
              className={`osb-api-tab-btn ${activeTab === 'console' ? 'active' : ''}`}
              onClick={() => setActiveTab('console')}
            >
              <LuTerminal size={14} />
              <span>Console</span>
            </button>
            <button
              className={`osb-api-tab-btn ${activeTab === 'history' ? 'active' : ''}`}
              onClick={() => setActiveTab('history')}
            >
              <LuClock size={14} />
              <span>History ({history.length})</span>
            </button>
          </div>
        </div>
      </div>

      {activeTab === 'history' ? (
        <div className="osb-api-history-container">
          <div className="osb-api-history-header">
            <h3>Request History ({history.length})</h3>
            {history.length > 0 && (
              <Btn size="xs" variant="outline" icon={<LuTrash2 size={12} />} onClick={() => setHistory([])}>
                Clear History
              </Btn>
            )}
          </div>
          {history.length === 0 ? (
            <div className="osb-api-empty-state">
              <LuClock size={36} className="osb-muted" />
              <p>No requests executed yet. Run queries from the console to see them here.</p>
            </div>
          ) : (
            <div className="osb-api-history-list">
              {history.map((item) => (
                <div key={item.id} className="osb-api-history-card">
                  <div className="osb-api-history-row-top">
                    <span className={methodBadgeClass(item.method)}>{item.method}</span>
                    <code className="osb-api-history-path">{item.path}</code>
                    <span
                      className={`osb-api-status-badge ${
                        item.status && item.status >= 200 && item.status < 300 ? 'ok' : 'err'
                      }`}
                    >
                      {item.status || 'ERR'}
                    </span>
                    <span className="osb-api-history-time">{item.durationMs}ms</span>
                    <span className="osb-api-history-date">{new Date(item.timestamp).toLocaleTimeString()}</span>
                  </div>
                  {item.directory && (
                    <div className="osb-api-history-meta">
                      <LuFolder size={12} />
                      <span>{item.directory}</span>
                    </div>
                  )}
                  <div className="osb-api-history-actions">
                    <Btn size="xs" variant="primary" icon={<LuPlay size={12} />} onClick={() => handleReplayHistory(item)}>
                      Replay
                    </Btn>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="osb-api-workspace">
          {/* Left Sidebar: Operations Navigator */}
          <div className="osb-api-sidebar">
            <div className="osb-api-search-box">
              <LuSearch size={14} className="osb-muted" />
              <input
                type="text"
                placeholder="Search endpoints (e.g. sessions, config)..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              {search && (
                <button className="osb-api-clear-search" onClick={() => setSearch('')}>
                  &times;
                </button>
              )}
            </div>

            {loadingSpec ? (
              <div className="osb-api-sidebar-loading">
                <Spinner />
                <span>Loading OpenAPI spec...</span>
              </div>
            ) : specError ? (
              <div className="osb-api-sidebar-error">
                <LuShieldAlert size={20} className="text-red-400" />
                <p>Failed to load API spec: {specError}</p>
              </div>
            ) : (
              <div className="osb-api-endpoint-tree">
                {Object.entries(groupedOperations.groups).map(([tag, ops]) => {
                  const isCollapsed = collapsedTags[tag]
                  return (
                    <div key={tag} className="osb-api-tag-group">
                      <div
                        className="osb-api-tag-header"
                        onClick={() => setCollapsedTags((prev) => ({ ...prev, [tag]: !prev[tag] }))}
                      >
                        <span className="osb-api-tag-name">
                          {tag.toUpperCase()} ({ops.length})
                        </span>
                        {isCollapsed ? <LuChevronRight size={14} /> : <LuChevronDown size={14} />}
                      </div>
                      {!isCollapsed && (
                        <div className="osb-api-tag-items">
                          {ops.map((op) => {
                            const isSelected = selectedOpKey === op.key
                            return (
                              <button
                                key={op.key}
                                className={`osb-api-op-item ${isSelected ? 'active' : ''}`}
                                onClick={() => handleSelectOperation(op.key)}
                              >
                                <span className={methodBadgeClass(op.method)}>{op.method}</span>
                                <div className="osb-api-op-info">
                                  <span className="osb-api-op-path">{op.path}</span>
                                  {op.operation.summary && (
                                    <span className="osb-api-op-summary">{op.operation.summary}</span>
                                  )}
                                </div>
                              </button>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )
                })}

                {/* Restricted / Needs Live Connection Group */}
                {groupedOperations.restrictedList.length > 0 && (
                  <div className="osb-api-tag-group restricted-group">
                    <div
                      className="osb-api-tag-header"
                      onClick={() => setRestrictedOpen(!restrictedOpen)}
                    >
                      <span className="osb-api-tag-name text-yellow-500">
                        Needs a live connection ({groupedOperations.restrictedList.length})
                      </span>
                      {restrictedOpen ? <LuChevronDown size={14} /> : <LuChevronRight size={14} />}
                    </div>
                    {restrictedOpen && (
                      <div className="osb-api-tag-items">
                        {groupedOperations.restrictedList.map((op) => (
                          <div key={op.key} className="osb-api-op-item restricted disabled" title={op.reason}>
                            <span className={methodBadgeClass(op.method)}>{op.method}</span>
                            <div className="osb-api-op-info">
                              <span className="osb-api-op-path">{op.path}</span>
                              <span className="osb-api-op-summary text-faint">{op.reason}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Right Main Pane: Request Builder & Response Viewer */}
          <div className="osb-api-main-pane">
            {currentSelectedOp ? (
              <div className="osb-api-builder-layout">
                {/* Request Configuration Section */}
                <div className="osb-api-request-section">
                  <div className="osb-api-request-header">
                    <div className="osb-api-request-title-row">
                      <span className={methodBadgeClass(currentSelectedOp.method)}>
                        {currentSelectedOp.method}
                      </span>
                      <code className="osb-api-selected-path">{currentSelectedOp.path}</code>
                    </div>
                    {currentSelectedOp.operation.summary && (
                      <p className="osb-api-request-summary">{currentSelectedOp.operation.summary}</p>
                    )}
                    {currentSelectedOp.operation.description && (
                      <p className="osb-api-request-desc">{currentSelectedOp.operation.description}</p>
                    )}
                  </div>

                  <div className="osb-api-form-grid">
                    {/* Optional Location Picker */}
                    {directories && directories.length > 0 && (
                      <div className="osb-api-field-group">
                        <label className="osb-api-field-label">
                          <LuFolder size={12} />
                          <span>Working Directory / Project Location</span>
                        </label>
                        <div className="osb-api-dir-selector">
                          <button
                            type="button"
                            className={`osb-api-dir-btn ${!selectedDirectory ? 'active' : ''}`}
                            onClick={() => setSelectedDirectory('')}
                          >
                            Default (Global)
                          </button>
                          {directories.map((dir) => (
                            <button
                              key={dir.directory}
                              type="button"
                              className={`osb-api-dir-btn ${selectedDirectory === dir.directory ? 'active' : ''}`}
                              onClick={() => setSelectedDirectory(dir.directory)}
                              title={dir.directory}
                            >
                              {dir.name}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Path Parameters */}
                    {currentSelectedOp.operation.parameters?.some((p) => p.in === 'path') && (
                      <div className="osb-api-field-group">
                        <label className="osb-api-field-label">Path Parameters</label>
                        <div className="osb-api-params-subgrid">
                          {currentSelectedOp.operation.parameters
                            .filter((p) => p.in === 'path')
                            .map((param) => (
                              <div key={param.name} className="osb-api-param-row">
                                <span className="osb-api-param-name">
                                  {param.name}
                                  {param.required && <span className="osb-api-required">*</span>}
                                </span>
                                <input
                                  type="text"
                                  className="osb-api-input"
                                  value={pathParams[param.name] || ''}
                                  onChange={(e) =>
                                    setPathParams((prev) => ({ ...prev, [param.name]: e.target.value }))
                                  }
                                  placeholder={param.description || param.name}
                                />
                              </div>
                            ))}
                        </div>
                      </div>
                    )}

                    {/* Query Parameters */}
                    {currentSelectedOp.operation.parameters?.some((p) => p.in === 'query') && (
                      <div className="osb-api-field-group">
                        <label className="osb-api-field-label">Query Parameters</label>
                        <div className="osb-api-params-subgrid">
                          {currentSelectedOp.operation.parameters
                            .filter((p) => p.in === 'query')
                            .map((param) => (
                              <div key={param.name} className="osb-api-param-row">
                                <span className="osb-api-param-name">
                                  {param.name}
                                  {param.required && <span className="osb-api-required">*</span>}
                                </span>
                                <input
                                  type="text"
                                  className="osb-api-input"
                                  value={queryParams[param.name] || ''}
                                  onChange={(e) =>
                                    setQueryParams((prev) => ({ ...prev, [param.name]: e.target.value }))
                                  }
                                  placeholder={param.description || 'comma-separated for arrays'}
                                />
                              </div>
                            ))}
                        </div>
                      </div>
                    )}

                    {/* Request Body Editor */}
                    {currentSelectedOp.operation.requestBody && (
                      <div className="osb-api-field-group">
                        <div className="osb-api-body-label-row">
                          <label className="osb-api-field-label">
                            <LuSlidersHorizontal size={12} />
                            <span>Request Body (JSON)</span>
                          </label>
                          <Btn
                            size="xs"
                            variant="outline"
                            onClick={() => {
                              const jsonContent = currentSelectedOp.operation.requestBody?.content?.['application/json']
                              if (jsonContent?.schema) {
                                const skeleton = generateSkeleton(jsonContent.schema)
                                setRequestBodyText(JSON.stringify(skeleton, null, 2))
                              }
                            }}
                          >
                            Reset Skeleton
                          </Btn>
                        </div>
                        <textarea
                          className="osb-api-textarea osb-mono"
                          rows={8}
                          value={requestBodyText}
                          onChange={(e) => setRequestBodyText(e.target.value)}
                          placeholder="Enter JSON request body..."
                        />
                        {bodyError && <span className="osb-api-error-text">{bodyError}</span>}
                      </div>
                    )}

                    {/* Send Button */}
                    <div className="osb-api-send-row">
                      <Btn
                        variant="primary"
                        loading={executing}
                        icon={<LuSend size={14} />}
                        onClick={handleExecute}
                      >
                        Send Request
                      </Btn>
                    </div>
                  </div>
                </div>

                {/* Response Viewer Section */}
                <div className="osb-api-response-section">
                  <div className="osb-api-response-header-bar">
                    <span className="osb-api-section-title">Response</span>
                    {responseResult && (
                      <div className="osb-api-response-meta">
                        <span
                          className={`osb-api-status-pill-badge ${
                            responseResult.status >= 200 && responseResult.status < 300 ? 'ok' : 'err'
                          }`}
                        >
                          Status: {responseResult.status}
                        </span>
                        {responseResult.durationMs !== undefined && (
                          <span className="osb-api-duration">{responseResult.durationMs}ms</span>
                        )}
                        <div className="osb-api-response-tabs">
                          <button
                            className={`osb-api-rtab ${responseTab === 'pretty' ? 'active' : ''}`}
                            onClick={() => setResponseTab('pretty')}
                          >
                            Pretty
                          </button>
                          <button
                            className={`osb-api-rtab ${responseTab === 'raw' ? 'active' : ''}`}
                            onClick={() => setResponseTab('raw')}
                          >
                            Raw
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="osb-api-response-body">
                    {!responseResult ? (
                      <div className="osb-api-empty-response">
                        <LuPlay size={32} className="osb-muted" />
                        <p>Configure parameters and click <strong>Send Request</strong> to inspect responses.</p>
                      </div>
                    ) : (
                      <div className="osb-api-response-content">
                        {/* Check if base64 image */}
                        {responseResult.base64 && responseResult.mime?.startsWith('image/') ? (
                          <div className="osb-api-image-preview">
                            <img
                              src={`data:${responseResult.mime};base64,${responseResult.base64}`}
                              alt="Response Preview"
                            />
                            <a
                              className="osb-api-download-link"
                              href={`data:${responseResult.mime};base64,${responseResult.base64}`}
                              download="response-download"
                            >
                              <LuExternalLink size={12} /> Download Image
                            </a>
                          </div>
                        ) : responseResult.base64 ? (
                          <div className="osb-api-file-download">
                            <LuFolder size={24} />
                            <p>Binary response ({responseResult.mime || 'application/octet-stream'})</p>
                            <a
                              className="osb-api-download-btn"
                              href={`data:${responseResult.mime || 'application/octet-stream'};base64,${responseResult.base64}`}
                              download="download"
                            >
                              Download File
                            </a>
                          </div>
                        ) : (
                          <div className="osb-api-json-view-container">
                            <div className="osb-api-copy-bar">
                              <Btn
                                size="xs"
                                variant="outline"
                                icon={copiedResponse ? <LuCheck size={12} /> : <LuCopy size={12} />}
                                onClick={async () => {
                                  try {
                                    const textToCopy =
                                      responseTab === 'pretty'
                                        ? JSON.stringify(responseResult.data ?? responseResult.text, null, 2)
                                        : responseResult.text || JSON.stringify(responseResult.data)
                                    await navigator.clipboard.writeText(textToCopy)
                                    setCopiedResponse(true)
                                    window.setTimeout(() => setCopiedResponse(false), 2000)
                                  } catch {}
                                }}
                              >
                                {copiedResponse ? 'Copied' : 'Copy Output'}
                              </Btn>
                            </div>
                            <pre className="osb-api-pre osb-mono">
                              {responseTab === 'pretty'
                                ? JSON.stringify(responseResult.data ?? responseResult.text, null, 2)
                                : responseResult.text || JSON.stringify(responseResult.data, null, 2)}
                            </pre>
                            {responseResult.truncated && (
                              <Notice tone="warning">Response output was truncated for display.</Notice>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              <div className="osb-api-empty-state">
                <LuList size={36} className="osb-muted" />
                <p>Select an endpoint from the left sidebar to start testing.</p>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
