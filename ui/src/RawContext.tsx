import { useEffect, useState } from 'react'
import { LuRefreshCw } from 'react-icons/lu'
import { Btn, ICON_SMALL, Spinner } from './ui'
import './raw-context.css'

type Part = {
  index: number
  slot: 'system' | 'tools' | 'messages'
  role: 'system' | 'tools' | 'user' | 'assistant' | 'tool'
  title: string
  wire: string
  tokens: number
  text?: string
}
type Report = {
  sessionID: string
  source: 'live' | 'estimated'
  measuredPrompt: number
  parts: Part[]
}
type State = { data: Report } | { error: string } | null
type Props = {
  sessionID: string
  directory?: string
  rpc: <T>(method: string, params?: Record<string, unknown>) => Promise<T>
}

const count = new Intl.NumberFormat('en-US')

export function RawContext({ sessionID, directory, rpc }: Props) {
  const [includePrompt, setIncludePrompt] = useState(false)
  const [revision, refresh] = useState(0)

  return (
    <div className="osb-raw-context">
      <div className="osb-raw-actions">
        <Btn size="xs" variant="outline" onClick={() => setIncludePrompt((enabled) => !enabled)}>
          {includePrompt ? 'Hide prompt text' : 'Load prompt text'}
        </Btn>
        <button type="button" className="osb-iconbtn" aria-label="Refresh raw context" title="Refresh raw context" onClick={() => refresh((n) => n + 1)}>
          <LuRefreshCw {...ICON_SMALL} />
        </button>
      </div>
      <p className="osb-muted">Parts are listed in model input order. Only system prompt and tool definition text can be loaded here; chat message bodies stay in the transcript.</p>
      <ContextReport key={JSON.stringify([sessionID, directory, includePrompt, revision])}
        sessionID={sessionID} directory={directory} rpc={rpc} includePrompt={includePrompt} />
    </div>
  )
}

function ContextReport({ sessionID, directory, rpc, includePrompt }: Props & { includePrompt: boolean }) {
  const [state, setState] = useState<State>(null)
  useEffect(() => {
    let current = true
    void rpc<{ status: number; truncated?: boolean; data?: { data?: Report } }>('api.request', {
      method: 'GET',
      path: `/api/experimental/session/${encodeURIComponent(sessionID)}/context/raw`,
      query: { includePrompt },
      ...(directory ? { directory } : {}),
    }).then((response) => {
      if (!current) return
      if (response.status === 404) throw new Error('Raw context is unavailable for this session or OpenCode version.')
      if (response.status !== 200) throw new Error(`OpenCode returned HTTP ${response.status}.`)
      if (response.truncated) throw new Error('The raw context report exceeds the relay size limit.')
      const data = response.data?.data
      if (data?.sessionID !== sessionID || !['live', 'estimated'].includes(data.source) ||
        !Number.isFinite(data.measuredPrompt) || !Array.isArray(data.parts) || data.parts.some((part) =>
          !part || !Number.isSafeInteger(part.index) || !['system', 'tools', 'messages'].includes(part.slot) ||
          !['system', 'tools', 'user', 'assistant', 'tool'].includes(part.role) ||
          !Number.isFinite(part.tokens) || typeof part.title !== 'string' || typeof part.wire !== 'string')) {
        throw new Error('OpenCode did not return a complete raw context report for this session.')
      }
      setState({ data })
    }).catch((error: unknown) => {
      if (current) setState({ error: error instanceof Error ? error.message : 'Could not load raw context. Refresh to try again.' })
    })
    return () => { current = false }
  }, [sessionID, directory, rpc, includePrompt])

  if (!state) return <p className="osb-card-wait" role="status"><Spinner /> Loading raw context…</p>
  if ('error' in state) return <p className="osb-msg-error" role="alert">{state.error}</p>
  const { source, measuredPrompt, parts } = state.data
  return (
    <>
      <p className="osb-muted">
        {source === 'estimated' ? 'Estimated context; no live prompt snapshot' : 'Live prompt snapshot'}
        {measuredPrompt > 0 ? ` · ${count.format(measuredPrompt)} measured prompt tokens` : ''}
      </p>
      {parts.length ? (
        <ol className="osb-raw-parts" aria-label="Active context parts">
          {parts.map((part) => {
            const heading = <>
              <span className="osb-muted osb-raw-role">{part.role}</span>{' '}
              <strong>{part.title || part.wire}</strong>{' '}
              <span className="osb-muted">{count.format(part.tokens)} tokens</span>
            </>
            const text = includePrompt && part.slot !== 'messages' && typeof part.text === 'string' ? part.text : ''
            return (
              <li key={part.index} className="osb-raw-context-part" data-index={part.index} data-slot={part.slot}>
                {text ? <details><summary>{heading}</summary><pre className="osb-raw-part-text">{text}</pre></details> : heading}
              </li>
            )
          })}
        </ol>
      ) : <p className="osb-muted">No context parts reported.</p>}
    </>
  )
}
