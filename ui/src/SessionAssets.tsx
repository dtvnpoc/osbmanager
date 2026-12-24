import { useEffect, useState } from 'react'
import { LuFileText, LuFilm, LuImage, LuMusic, LuRefreshCw } from 'react-icons/lu'
import { formatBytes } from './attachments'
import { Btn, ICON_SMALL, Spinner } from './ui'
import './session-assets.css'

const kinds = { image: LuImage, video: LuFilm, audio: LuMusic, document: LuFileText }
const sources: Record<string, string> = { user: 'Attachment', tool: 'Tool', generated: 'Generated', reply: 'Reply', written: 'Written' }
const raster = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif'])
const previewLimit = 256 * 1024
const blobID = /^blob_[0-9a-f]{12}[0-9A-Za-z]{14}$/

type Rpc = <T>(method: string, params?: Record<string, unknown>) => Promise<T>
type Asset = {
  id: string
  sessionID: string
  type: keyof typeof kinds
  source: string
  name?: string
  bytes?: number
  blobID?: string
  mime: string
}
type Page = { data: Asset[]; cursor: { next?: string | null } }
type State = { rows: Asset[]; next: string | null }

export function SessionAssets({ sessionID, directory, rpc, revision = 0 }: {
  sessionID: string
  directory?: string
  rpc: Rpc
  revision?: number
}) {
  const [refresh, setRefresh] = useState(0)
  // An upstream change invalidates the cursor; go back to the first page instead of reusing it.
  return (
    <AssetPage key={JSON.stringify([sessionID, directory, revision, refresh])}
      sessionID={sessionID} directory={directory} rpc={rpc}
      onRefresh={() => setRefresh((n) => n + 1)} />
  )
}

function AssetPage({ sessionID, directory, rpc, onRefresh }: {
  sessionID: string
  directory?: string
  rpc: Rpc
  onRefresh: () => void
}) {
  const [page, setPage] = useState<State | null>(null)
  const [request, setRequest] = useState<{ cursor?: string } | null>({})
  const [error, setError] = useState('')
  useEffect(() => {
    if (!request) return
    let current = true
    const { cursor } = request
    void rpc<{ status: number; truncated?: boolean; data?: Partial<Page> }>('api.request', {
      method: 'GET',
      path: `/api/experimental/session/${encodeURIComponent(sessionID)}/asset`,
      query: { order: 'desc', limit: 24, ...(cursor ? { cursor } : {}) },
      ...(directory ? { directory } : {}),
    }).then((response) => {
      if (!current) return
      if (response.status === 503) throw new Error('Session assets are disabled on this OpenCode host.')
      if (response.status === 404) throw new Error('Session assets are unavailable for this session or OpenCode version.')
      if (response.status !== 200) throw new Error(`OpenCode returned HTTP ${response.status}.`)
      const items = response.data?.data
      const next = response.data?.cursor?.next
      if (response.truncated || !Array.isArray(items) || (next != null && typeof next !== 'string') ||
        items.some((item) => !item || item.sessionID !== sessionID || typeof item.id !== 'string' || !Object.hasOwn(kinds, item.type))) {
        throw new Error('OpenCode did not return a complete asset list for this session.')
      }
      setPage((previous) => {
        const rows = new Map((cursor ? previous?.rows ?? [] : []).map((asset) => [asset.id, asset]))
        for (const item of items) rows.set(item.id, item)
        return { rows: [...rows.values()], next: next !== cursor ? next ?? null : null }
      })
    }).catch((caught: unknown) => {
      if (current) setError(caught instanceof Error ? caught.message : 'Could not load session assets.')
    }).finally(() => {
      if (current) setRequest(null)
    })
    return () => { current = false }
  }, [request, rpc, sessionID, directory])

  return (
    <div className="osb-session-assets" aria-busy={!!request}>
      <div className="osb-assets-header">
        <span className="osb-muted" role="status">
          {page ? page.rows.length ? `${page.rows.length} loaded` : 'No assets in this session.' : request ? 'Loading session assets…' : ''}
        </span>
        <button type="button" className="osb-iconbtn" aria-label="Refresh assets" title="Refresh assets" disabled={!!request} onClick={onRefresh}>
          {request && !page ? <Spinner /> : <LuRefreshCw {...ICON_SMALL} />}
        </button>
      </div>
      {error ? <p className="osb-msg-error" role="alert">{error}</p> : null}
      {page?.rows.length ? (
        <ul className="osb-assets-list" aria-label="Assets in this session">
          {page.rows.map((asset) => {
            const Icon = kinds[asset.type]
            // Names are untrusted. Never use them as links or fall back to an upstream path.
            const name = typeof asset.name === 'string' ? asset.name.split(/[\\/]/).at(-1) : undefined
            const source = Object.hasOwn(sources, asset.source) ? sources[asset.source] : undefined
            const size = typeof asset.bytes === 'number' && Number.isFinite(asset.bytes) && asset.bytes >= 0 ? formatBytes(asset.bytes) : undefined
            return (
              <li key={asset.id} className="osb-asset-item">
                <Icon {...ICON_SMALL} aria-hidden />
                <div className="osb-asset-details">
                  <strong className="osb-asset-name">{name || `Unnamed ${asset.type}`}</strong>
                  <span className="osb-muted">{[asset.type, source, size].filter(Boolean).join(' · ')}</span>
                  {asset.type === 'image' && raster.has(asset.mime) && typeof asset.blobID === 'string' &&
                    blobID.test(asset.blobID) && typeof asset.bytes === 'number' && asset.bytes > 0 && asset.bytes <= previewLimit ? (
                      <AssetPreview key={asset.blobID} id={asset.blobID} mime={asset.mime} name={name || 'Image attachment'} rpc={rpc} />
                    ) : null}
                </div>
              </li>
            )
          })}
        </ul>
      ) : null}
      {page?.next ? (
        <Btn size="xs" variant="outline" loading={!!request} onClick={() => { setError(''); setRequest({ cursor: page.next! }) }}>Load more</Btn>
      ) : null}
    </div>
  )
}

function AssetPreview({ id, mime, name, rpc }: { id: string; mime: string; name: string; rpc: Rpc }) {
  const [requested, setRequested] = useState(false)
  const [url, setUrl] = useState('')
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!requested) return
    let active = true
    let objectURL = ''
    void rpc<{ status: number; truncated?: boolean; mime?: string; base64?: string }>('api.request', {
      method: 'GET', path: `/api/experimental/blob/${id}/content`,
    }).then((response) => {
      if (!active) return
      if (response.status !== 200 || response.truncated || response.mime !== mime ||
          typeof response.base64 !== 'string' || response.base64.length > Math.ceil(previewLimit / 3) * 4) {
        throw new Error('Invalid preview')
      }
      const bytes = Uint8Array.from(atob(response.base64), (c) => c.charCodeAt(0))
      if (!bytes.length || bytes.length > previewLimit) throw new Error('Invalid preview size')
      objectURL = URL.createObjectURL(new Blob([bytes], { type: mime }))
      setUrl(objectURL)
    }).catch(() => { if (active) setFailed(true) })
    return () => {
      active = false
      if (objectURL) URL.revokeObjectURL(objectURL)
    }
  }, [id, mime, requested, rpc])

  if (failed) return <span className="osb-muted" role="status">Preview unavailable.</span>
  if (url) return <img className="osb-asset-preview" src={url} alt={name} onError={() => setFailed(true)} />
  return <Btn size="xs" variant="outline" loading={requested} onClick={() => setRequested(true)}>Preview image</Btn>
}
