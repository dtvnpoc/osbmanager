import { useEffect, useState } from 'react'
import { LuRefreshCw } from 'react-icons/lu'
import { Btn, ICON_SMALL, Spinner } from './ui'
import './context-usage.css'

type Usage = {
  sessionID: string
  estimatedTotal: number
  window: { measured: number; limit: number }
  buckets: { id: string; tokens: number }[]
}
type LoadState = { data: Usage } | { error: string } | null

const labels: Record<string, string> = {
  baseline: 'System prompt',
  cm_catalog: 'Tool catalog',
  codemode: 'Code Mode',
  agents_global: 'Global instructions',
  agents_local: 'Project instructions',
  mcp: 'MCP',
}
const tokens = new Intl.NumberFormat('en-US')

export function ContextUsage({ sessionID, directory, rpc }: {
  sessionID: string
  directory?: string
  rpc: <T>(method: string, params?: Record<string, unknown>) => Promise<T>
}) {
  const [revision, refresh] = useState(0)
  const [state, setState] = useState<LoadState>(null)
  useEffect(() => {
    let current = true
    void rpc<{ status: number; truncated?: boolean; data?: { data?: Usage } }>('api.request', {
      method: 'GET',
      path: `/api/experimental/session/${encodeURIComponent(sessionID)}/context/usage`,
      query: { includeText: false, topItems: 1 },
      ...(directory ? { directory } : {}),
    }).then((response) => {
      if (response.status === 404) throw new Error('Context usage is unavailable for this session or OpenCode version.')
      if (response.status !== 200) throw new Error(`OpenCode returned HTTP ${response.status}.`)
      const data = response.data?.data
      if (response.truncated || data?.sessionID !== sessionID || !data.window || !Array.isArray(data.buckets)) {
        throw new Error('OpenCode did not return a complete context report for this session.')
      }
      if (current) setState({ data })
    }).catch((error: unknown) => {
      if (current) setState({ error: error instanceof Error ? error.message : 'Could not load context usage.' })
    })
    return () => { current = false }
  }, [sessionID, directory, rpc, revision])

  const reload = () => { setState(null); refresh((value) => value + 1) }
  if (!state) return <p className="osb-card-wait" role="status"><Spinner /> Loading context usage…</p>
  if ('error' in state) return (
    <div className="osb-context-usage">
      <p role="alert">{state.error}</p>
      <Btn size="xs" variant="outline" onClick={reload}>Retry</Btn>
    </div>
  )

  const { window: { measured, limit }, estimatedTotal, buckets } = state.data
  const hasMeasurement = measured > 0
  const occupancy = hasMeasurement ? measured : estimatedTotal
  const percent = limit > 0 ? Math.round((occupancy / limit) * 100) : null
  const top = buckets.filter((bucket) => bucket.tokens > 0).sort((a, b) => b.tokens - a.tokens).slice(0, 8)
  return (
    <div className="osb-context-usage">
      <div className="osb-context-summary">
        <div>
          <strong>{tokens.format(occupancy)}</strong>
          {limit > 0 ? ` / ${tokens.format(limit)}` : ''} tokens
          {percent !== null ? ` (${percent}%)` : ''}
          <div className="osb-muted">{hasMeasurement ? 'Measured at the last model step' : 'Estimated; no model measurement yet'}</div>
        </div>
        <button type="button" className="osb-iconbtn" aria-label="Refresh context usage" title="Refresh context usage" onClick={reload}>
          <LuRefreshCw {...ICON_SMALL} />
        </button>
      </div>
      {top.length > 0 ? (
        <>
          <p className="osb-muted">Estimated tokens by category</p>
          <dl className="osb-context-buckets">
            {top.map(({ id, tokens: count }) => (
              <div key={id}><dt>{labels[id] ?? id.replaceAll('_', ' ')}</dt><dd>{tokens.format(count)}</dd></div>
            ))}
          </dl>
        </>
      ) : null}
    </div>
  )
}
