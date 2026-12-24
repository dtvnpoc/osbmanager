import { useEffect, useState } from 'react'
import { LuArchiveRestore, LuArrowLeft, LuRefreshCw } from 'react-icons/lu'
import { Btn, Empty, ICON_SMALL, Page, Spinner } from './ui'
import './archived-sessions.css'

type Item = { id: string; title?: string; location?: { directory?: string }; time?: { archived?: number } }
type PageData = { data: Item[]; cursor: { next?: string | null } }
type Props = {
  rpc: <T>(method: string, params?: Record<string, unknown>) => Promise<T>
  onRestored?: () => void
  onBack: () => void
}

export function ArchivedSessions({ rpc, onRestored, onBack }: Props) {
  const [items, setItems] = useState<Item[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [request, setRequest] = useState<{ cursor?: string } | null>({})
  const [restore, setRestore] = useState<string | null>(null)
  const [error, setError] = useState('')
  const pending = !!request || !!restore

  useEffect(() => {
    if (!request) return
    let active = true
    const { cursor } = request
    void rpc<{status: number; truncated?: boolean; data?: PageData}>('api.request', {
      method: 'GET', path: '/api/session',
      query: { archived: true, parentID: 'null', order: 'desc', limit: 30, ...(cursor ? { cursor } : {}) },
    }).then((result) => {
      if (!active) return
      if (result.status !== 200) throw new Error(`OpenCode returned HTTP ${result.status}.`)
      const rows = result.data?.data
      const next = result.data?.cursor?.next
      if (result.truncated || !Array.isArray(rows) || (next != null && typeof next !== 'string') ||
          rows.some((row) => !row || typeof row.id !== 'string' || !row.id || typeof row.time?.archived !== 'number')) {
        throw new Error('OpenCode did not return a complete archived session list.')
      }
      setItems((previous) => [...new Map([...(cursor ? previous : []), ...rows].map((row) => [row.id, row])).values()])
      setNext(next !== cursor ? next ?? null : null)
    }).catch((error: unknown) => {
      if (active) setError(error instanceof Error ? error.message : 'Could not load archived sessions.')
    }).finally(() => { if (active) setRequest(null) })
    return () => { active = false }
  }, [rpc, request])

  useEffect(() => {
    if (!restore) return
    let active = true
    void rpc<{status: number}>('api.request', {
      method: 'PATCH', path: `/api/session/${encodeURIComponent(restore)}`, body: { archived: false },
    }).then((result) => {
      if (!active) return
      if (result.status !== 204) throw new Error(`Could not restore session (HTTP ${result.status}).`)
      setItems((current) => current.filter((row) => row.id !== restore))
      setRequest({})
      onRestored?.()
    }).catch((error: unknown) => {
      if (active) setError(error instanceof Error ? error.message : 'Could not restore session.')
    }).finally(() => { if (active) setRestore(null) })
    return () => { active = false }
  }, [rpc, restore, onRestored])

  function load(cursor?: string) {
    setError('')
    setRequest({ cursor })
  }
  return (
    <Page title="Archived sessions">
      <div className="osb-archive-actions">
        <Btn size="xs" variant="outline" icon={<LuArrowLeft {...ICON_SMALL} />} onClick={onBack}>Back to sessions</Btn>
        <button type="button" className="osb-iconbtn" title="Refresh archived sessions" aria-label="Refresh archived sessions" disabled={pending} onClick={() => load()}>
          <LuRefreshCw {...ICON_SMALL} />
        </button>
      </div>
      {error ? <p role="alert" className="osb-msg-error">{error}</p> : null}
      {request && !items.length ? <p role="status" className="osb-card-wait"><Spinner /> Loading archived sessions…</p> : null}
      {!pending && !error && !items.length ? <Empty>No archived sessions.</Empty> : null}
      {items.length ? (
        <ul className="osb-archived-sessions" aria-label="Archived sessions">
          {items.map((item) => {
            const title = typeof item.title === 'string' && item.title ? item.title : 'Untitled session'
            const directory = typeof item.location?.directory === 'string' ? item.location.directory : ''
            return (
              <li key={item.id} className="osb-archive-row">
                <div><strong>{title}</strong>{directory ? <div className="osb-muted">{directory}</div> : null}</div>
                <Btn size="xs" variant="outline" aria-label={`Restore ${title}`} icon={<LuArchiveRestore {...ICON_SMALL} />} loading={restore === item.id} disabled={pending}
                  onClick={() => { setError(''); setRestore(item.id) }}>Restore</Btn>
              </li>
            )
          })}
        </ul>
      ) : null}
      {next ? <Btn size="xs" variant="outline" disabled={pending} onClick={() => load(next)}>Load more</Btn> : null}
    </Page>
  )
}
