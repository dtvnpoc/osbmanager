import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Input } from '@chakra-ui/react'
import { Btn, Page } from './ui'
import { Select } from './Select'
import type { Project } from './types'
import './import-session.css'

// Leave space for the surrounding RPC envelope under the existing relay limit.
const MAX_BYTES = 1800 * 1024
const sizeError = 'This export exceeds the 1,800 KiB import limit.'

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

export function ImportSession({ onImport, onBack, onImported, projects, defaultDirectory, clientName }: {
  onImport: (body: Record<string, unknown>) => Promise<void>
  onBack: () => void
  onImported: () => void
  projects: readonly Project[]
  defaultDirectory: string
  clientName: string
}) {
  const [file, setFile] = useState<File>()
  const [selected, setSelected] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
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

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!file || !directory || lock.current) return
    lock.current = true
    setPending(true)
    setError('')
    try {
      if (file.size > MAX_BYTES) throw new Error(sizeError)
      const text = await file.text()
      if (!active.current) return
      let json: unknown
      try { json = JSON.parse(text) } catch { throw new Error('The selected file is not valid JSON.') }
      const body = { ...readExport(json), location: { directory } }
      if (new TextEncoder().encode(JSON.stringify(body)).length > MAX_BYTES) throw new Error(sizeError)
      await onImport(body)
      if (active.current) onImported()
    } catch (caught) {
      if (active.current) setError(caught instanceof Error ? caught.message : 'Could not import the session.')
    } finally {
      lock.current = false
      if (active.current) setPending(false)
    }
  }

  return (
    <Page title="Import session" hint={clientName}>
      <form className="osb-import-session" onSubmit={(event) => void submit(event)}>
        <p className="osb-muted">Use an export you trust. Importing saves the transcript on this client without starting a model turn.</p>
        <label>
          OpenCode export
          <Input type="file" accept=".json,application/json" aria-label="OpenCode export" disabled={pending}
            onChange={(event) => { setFile(event.currentTarget.files?.[0]); setError('') }} />
        </label>
        <div>
          <div>Target location</div>
          <Select label="Target location" value={directory} options={[...locations.values()]} onChange={setSelected}
            placeholder="Choose a project" disabled={pending} width="100%" />
        </div>
        {error ? <p role="alert" className="osb-msg-error">{error}</p> : null}
        <div className="osb-import-actions">
          <Btn type="submit" variant="primary" disabled={!file || !directory} loading={pending}>Import session</Btn>
          <Btn variant="outline" disabled={pending} onClick={onBack}>Back to sessions</Btn>
        </div>
      </form>
    </Page>
  )
}
