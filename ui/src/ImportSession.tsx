import { useEffect, useRef, useState, type DragEvent, type FormEvent } from 'react'
import { LuFileJson, LuUpload, LuX } from 'react-icons/lu'
import { Btn, ICON, IconBtn, Page } from './ui'
import { Select } from './Select'
import type { Project } from './types'
import './import-session.css'

type Transcript = { info: Record<string, unknown>; messages: unknown[] }
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

function readExport(value: unknown): Transcript {
  const root = record(value)
  const envelope = record(root?.data) ?? root
  const info = record(envelope?.info ?? envelope?.session)
  const messages = envelope?.messages
  if (typeof info?.id !== 'string' || !info.id || !Array.isArray(messages)) {
    throw new Error('Choose an OpenCode JSON export containing session info and messages.')
  }
  return { info, messages }
}

function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KiB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}

export function ImportSession({ onImport, onBack, onImported, projects, defaultDirectory, clientName, limit }: {
  onImport: (
    source: File | Record<string, unknown>,
    directory: string,
    onProgress?: (done: number, total: number) => void,
  ) => Promise<void>
  onBack: () => void
  onImported: () => void
  projects: readonly Project[]
  defaultDirectory: string
  clientName: string
  /** Largest file this client takes (older plugins), or null for any size. */
  limit: number | null
}) {
  const [file, setFile] = useState<File>()
  const [selected, setSelected] = useState('')
  const [pending, setPending] = useState(false)
  const [progress, setProgress] = useState<number | null>(null)
  const [dragging, setDragging] = useState(false)
  const [error, setError] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const lock = useRef(false)
  const active = useRef(false)
  useEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])

  const locations = new Map(projects.map((project) => [project.directory, {
    value: project.directory, label: project.name || project.directory, description: project.directory,
  }]))
  if (defaultDirectory && !locations.has(defaultDirectory)) locations.set(defaultDirectory, {
    value: defaultDirectory, label: 'Client directory', description: defaultDirectory,
  })
  const directory = (locations.has(selected) && selected) || defaultDirectory || projects[0]?.directory || ''
  const tooBig = !!file && limit !== null && file.size > limit

  function pick(next: File | undefined) {
    setError('')
    if (next && !/\.json$/i.test(next.name) && next.type !== 'application/json') {
      setError('Choose a .json file exported from OpenCode.')
      return
    }
    setFile(next)
  }

  function drop(event: DragEvent) {
    event.preventDefault()
    setDragging(false)
    if (!pending) pick(event.dataTransfer.files?.[0])
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!file || !directory || tooBig || lock.current) return
    lock.current = true
    setPending(true)
    setProgress(null)
    setError('')
    try {
      if (limit === null) {
        // Sent to the client as is, in pieces; the client checks it is an export.
        await onImport(file, directory, (done, total) => {
          if (active.current) setProgress(total ? done / total : null)
        })
      } else {
        const text = await file.text()
        if (!active.current) return
        let json: unknown
        try { json = JSON.parse(text) } catch { throw new Error('The selected file is not valid JSON.') }
        await onImport(readExport(json), directory)
      }
      if (active.current) onImported()
    } catch (caught) {
      if (active.current) setError(caught instanceof Error ? caught.message : 'Could not import the session.')
    } finally {
      lock.current = false
      if (active.current) {
        setPending(false)
        setProgress(null)
      }
    }
  }

  return (
    <Page title="Import session" hint={clientName}>
      <form className="osb-import-session" onSubmit={(event) => void submit(event)}>
        <p className="osb-muted">
          Import a session exported from OpenCode (session menu → Export). It's saved on this computer
          without starting a model turn. Only import exports you trust.
        </p>
        <input ref={input} type="file" accept=".json,application/json" hidden aria-hidden tabIndex={-1}
          onChange={(event) => { pick(event.currentTarget.files?.[0]); event.currentTarget.value = '' }} />
        {file ? (
          <div className={`osb-import-file${tooBig ? ' is-bad' : ''}`}>
            <LuFileJson {...ICON} />
            <div className="osb-import-file-text">
              <div className="osb-ellipsis" title={file.name}>{file.name}</div>
              <div className="osb-muted">
                {size(file.size)}
                {tooBig ? ` · over the ${size(limit!)} this computer's OSB plugin takes; update it to 0.2.120 or later` : ''}
              </div>
            </div>
            <IconBtn label="Remove file" onClick={() => { if (!pending) setFile(undefined) }}>
              <LuX {...ICON} />
            </IconBtn>
          </div>
        ) : (
          <button type="button" className={`osb-import-drop${dragging ? ' is-over' : ''}`}
            disabled={pending}
            onClick={() => input.current?.click()}
            onDragOver={(event) => { event.preventDefault(); setDragging(true) }}
            onDragLeave={() => setDragging(false)}
            onDrop={drop}>
            <LuUpload size={20} className="osb-ico" />
            <span><strong>Choose an export</strong> or drop it here</span>
            <span className="osb-muted">{limit === null ? 'OpenCode .json export, any size' : `OpenCode .json export, up to ${size(limit)}`}</span>
          </button>
        )}
        <div className="osb-import-field">
          <div>Import into</div>
          <Select label="Import into" value={directory} options={[...locations.values()]} onChange={setSelected}
            placeholder="Choose a project" disabled={pending} width="100%" />
        </div>
        {pending && progress !== null ? (
          <div className="osb-import-progress" role="progressbar" aria-label="Uploading"
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)}>
            <span style={{ width: `${Math.round(progress * 100)}%` }} />
          </div>
        ) : null}
        {error ? <p role="alert" className="osb-msg-error">{error}</p> : null}
        <div className="osb-import-actions">
          <Btn type="submit" variant="primary" disabled={!file || !directory || tooBig} loading={pending}>
            {pending && progress !== null && progress < 1 ? `Uploading ${Math.round(progress * 100)}%` : 'Import session'}
          </Btn>
          <Btn variant="outline" disabled={pending} onClick={onBack}>Back to sessions</Btn>
        </div>
      </form>
    </Page>
  )
}
