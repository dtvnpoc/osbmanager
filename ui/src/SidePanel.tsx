import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  LuChevronDown,
  LuChevronRight,
  LuChevronsDownUp,
  LuChevronsUpDown,
  LuFile,
  LuFileCode,
  LuFolder,
  LuHouse,
  LuRefreshCw,
  LuX,
} from 'react-icons/lu'
import { live } from './live'
import { Select } from './Select'
import type { FileDiff, FsEntry, FsFile } from './types'
import { ICON_SMALL, Spinner } from './ui'

export type SidePanelTab = 'changes' | 'files'
type DiffSource = 'session' | 'working' | 'branch'

type Rpc = <T>(method: string, params?: Record<string, unknown>) => Promise<T>

const SOURCES = [
  { value: 'session', label: 'This session', description: 'Files the agent changed here' },
  { value: 'working', label: 'Working tree', description: 'Uncommitted changes in git' },
  { value: 'branch', label: 'Branch', description: 'Everything since the base branch' },
]

const errorText = (caught: unknown) => (caught instanceof Error ? caught.message : 'Request failed')

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} KB`
  return `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, '')} MB`
}

/* ---------- unified diff ---------- */

type DiffLine =
  | { kind: 'hunk'; text: string }
  | { kind: 'add' | 'del' | 'ctx'; text: string; old?: number; new?: number }
  | { kind: 'note'; text: string }

function parsePatch(patch: string): DiffLine[] {
  const lines: DiffLine[] = []
  let oldLine = 0
  let newLine = 0
  let inHunk = false
  for (const raw of patch.split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(raw)
    if (hunk) {
      oldLine = Number(hunk[1])
      newLine = Number(hunk[2])
      inHunk = true
      lines.push({ kind: 'hunk', text: raw })
      continue
    }
    if (!inHunk) continue // diff --git, index, ---, +++ headers
    if (raw.startsWith('+')) lines.push({ kind: 'add', text: raw.slice(1), new: newLine++ })
    else if (raw.startsWith('-')) lines.push({ kind: 'del', text: raw.slice(1), old: oldLine++ })
    else if (raw.startsWith('\\')) lines.push({ kind: 'note', text: raw.slice(2) })
    else if (raw.startsWith('diff --git')) inHunk = false
    else if (raw !== '' || lines.length)
      lines.push({ kind: 'ctx', text: raw.slice(1), old: oldLine++, new: newLine++ })
  }
  // A trailing empty context line comes from the final newline.
  const last = lines[lines.length - 1]
  if (last && last.kind === 'ctx' && last.text === '') lines.pop()
  return lines
}

function DiffBody({ patch, more }: { patch: string; more?: boolean }) {
  const lines = useMemo(() => parsePatch(patch), [patch])
  if (!lines.length) return <div className="osb-diff-empty">No text changes (binary or renamed file).</div>
  return (
    <div className="osb-diff-body" role="table" aria-label="Changes">
      {lines.map((line, index) =>
        line.kind === 'hunk' ? (
          <div key={index} className="osb-dl osb-dl-hunk" role="row">
            <span className="osb-dl-text">{line.text}</span>
          </div>
        ) : line.kind === 'note' ? (
          <div key={index} className="osb-dl osb-dl-note" role="row">
            <span className="osb-dl-text">{line.text}</span>
          </div>
        ) : (
          <div key={index} className={'osb-dl osb-dl-' + line.kind} role="row">
            <span className="osb-dl-num">{line.old ?? ''}</span>
            <span className="osb-dl-num">{line.new ?? ''}</span>
            <span className="osb-dl-sign">
              {line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '}
            </span>
            <span className="osb-dl-text">{line.text || ' '}</span>
          </div>
        ),
      )}
      {more ? <div className="osb-diff-empty">Diff cut short. Open the file to see all of it.</div> : null}
    </div>
  )
}

function statusLetter(status?: string) {
  switch (status) {
    case 'added':
      return 'A'
    case 'deleted':
      return 'D'
    case 'renamed':
      return 'R'
    case 'untracked':
      return 'U'
    default:
      return 'M'
  }
}

function splitPath(file: string) {
  const index = file.lastIndexOf('/')
  return index < 0 ? { dir: '', name: file } : { dir: file.slice(0, index + 1), name: file.slice(index + 1) }
}

/* ---------- Changes ---------- */

function ChangesTab({
  rpc,
  sessionID,
  live: isLive,
  clientId,
  onOpenFile,
}: {
  rpc: Rpc
  sessionID: string
  live: boolean
  clientId: string
  onOpenFile: (path: string) => void
}) {
  const [source, setSource] = useState<DiffSource>('session')
  const [diffs, setDiffs] = useState<FileDiff[] | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const generation = useRef(0)

  const load = useCallback(async () => {
    const id = ++generation.current
    setLoading(true)
    setError('')
    try {
      const next =
        source === 'session'
          ? await rpc<FileDiff[]>('sessions.diff', { sessionID })
          : await rpc<FileDiff[]>('vcs.diff', { sessionID, mode: source })
      if (id !== generation.current) return
      setDiffs(Array.isArray(next) ? next : [])
    } catch (caught) {
      if (id !== generation.current) return
      setError(errorText(caught))
      setDiffs([])
    } finally {
      if (id === generation.current) setLoading(false)
    }
  }, [rpc, sessionID, source])

  useEffect(() => {
    setDiffs(null)
    setOpen({})
    void load()
  }, [load])

  // File edits on the computer refresh the list (one request per second at most).
  const loadRef = useRef(load)
  loadRef.current = load
  useEffect(() => {
    if (!isLive) return
    let timer: number | undefined
    const off = live.subscribe({
      client: clientId,
      session: sessionID,
      onEvents: (events) => {
        const relevant = events.some(
          (event) =>
            event.type === 'filesystem.changed' ||
            event.type === 'vcs.branch.updated' ||
            event.type === 'session.tool.success' ||
            event.type.startsWith('session.revert.'),
        )
        if (!relevant) return
        window.clearTimeout(timer)
        timer = window.setTimeout(() => void loadRef.current(), 1_000)
      },
      onGap: () => {
        window.clearTimeout(timer)
        timer = window.setTimeout(() => void loadRef.current(), 1_000)
      },
    })
    return () => {
      window.clearTimeout(timer)
      off()
    }
  }, [isLive, clientId, sessionID])

  const totals = useMemo(
    () =>
      (diffs ?? []).reduce(
        (sum, diff) => ({ add: sum.add + (diff.additions || 0), del: sum.del + (diff.deletions || 0) }),
        { add: 0, del: 0 },
      ),
    [diffs],
  )
  const allOpen = !!diffs?.length && diffs.every((diff) => open[diff.file])

  return (
    <div className="osb-changes">
      <div className="osb-sp-toolbar">
        <Select
          label="Compare"
          value={source}
          options={SOURCES}
          onChange={(value) => setSource(value as DiffSource)}
          className="osb-sp-select"
        />
        <span className="osb-sp-totals">
          {diffs ? (
            <>
              <span>{diffs.length} file{diffs.length === 1 ? '' : 's'}</span>
              <span className="osb-add">+{totals.add}</span>
              <span className="osb-del">−{totals.del}</span>
            </>
          ) : null}
        </span>
        <button
          type="button"
          className="osb-iconbtn"
          title={allOpen ? 'Collapse all' : 'Expand all'}
          aria-label={allOpen ? 'Collapse all' : 'Expand all'}
          disabled={!diffs?.length}
          onClick={() =>
            setOpen(allOpen ? {} : Object.fromEntries((diffs ?? []).map((diff) => [diff.file, true])))
          }
        >
          {allOpen ? <LuChevronsDownUp {...ICON_SMALL} /> : <LuChevronsUpDown {...ICON_SMALL} />}
        </button>
        <button
          type="button"
          className="osb-iconbtn"
          title="Refresh"
          aria-label="Refresh changes"
          disabled={loading}
          onClick={() => void load()}
        >
          {loading ? <Spinner /> : <LuRefreshCw {...ICON_SMALL} />}
        </button>
      </div>

      {error ? <div className="osb-sp-error">{error}</div> : null}
      {diffs === null ? (
        <div className="osb-sp-wait">
          <Spinner /> Loading changes…
        </div>
      ) : diffs.length === 0 && !error ? (
        <div className="osb-sp-empty">
          {source === 'session'
            ? 'This session has not changed any files yet.'
            : source === 'working'
              ? 'No uncommitted changes.'
              : 'No changes on this branch.'}
        </div>
      ) : (
        <ul className="osb-dfiles">
          {diffs.map((diff) => {
            const expanded = !!open[diff.file]
            const { dir, name } = splitPath(diff.file)
            return (
              <li key={diff.file} className={'osb-dfile' + (expanded ? ' is-open' : '')}>
                <div className="osb-dfile-head">
                  <button
                    type="button"
                    className="osb-dfile-toggle"
                    aria-expanded={expanded}
                    onClick={() => setOpen((current) => ({ ...current, [diff.file]: !expanded }))}
                    title={diff.file}
                  >
                    {expanded ? <LuChevronDown {...ICON_SMALL} /> : <LuChevronRight {...ICON_SMALL} />}
                    <span className={'osb-dstatus osb-dstatus-' + statusLetter(diff.status)}>
                      {statusLetter(diff.status)}
                    </span>
                    <span className="osb-dfile-name">
                      <span className="osb-dfile-dir">{dir}</span>
                      <strong>{name}</strong>
                    </span>
                    <span className="osb-dfile-stats">
                      {diff.additions ? <span className="osb-add">+{diff.additions}</span> : null}
                      {diff.deletions ? <span className="osb-del">−{diff.deletions}</span> : null}
                    </span>
                  </button>
                  {diff.status !== 'deleted' ? (
                    <button
                      type="button"
                      className="osb-iconbtn osb-dfile-open"
                      title="Open file"
                      aria-label={`Open ${diff.file}`}
                      onClick={() => onOpenFile(diff.file)}
                    >
                      <LuFileCode {...ICON_SMALL} />
                    </button>
                  ) : null}
                </div>
                {expanded ? <DiffBody patch={diff.patch ?? ''} more={diff.more} /> : null}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

/* ---------- Files ---------- */

function FileViewer({ file }: { file: FsFile }) {
  const lines = useMemo(() => (file.text ?? '').split('\n'), [file.text])
  if (file.binary) {
    return (
      <div className="osb-sp-empty">
        Binary file, {formatSize(file.size)}. It cannot be shown here.
      </div>
    )
  }
  if (!file.text) return <div className="osb-sp-empty">This file is empty.</div>
  return (
    <>
      {file.truncated ? (
        <div className="osb-sp-note">
          Showing the first 512 KB of {formatSize(file.size)}.
        </div>
      ) : null}
      <div className="osb-code-view">
        <pre className="osb-code-gutter" aria-hidden>
          {lines.map((_, index) => index + 1).join('\n')}
        </pre>
        <pre className="osb-code-text">{file.text}</pre>
      </div>
    </>
  )
}

function FilesTab({
  rpc,
  sessionID,
  openPath,
  onOpened,
}: {
  rpc: Rpc
  sessionID: string
  /** A file to show, requested from the Changes tab. */
  openPath: string | null
  onOpened: () => void
}) {
  const [dir, setDir] = useState('')
  const [entries, setEntries] = useState<FsEntry[] | null>(null)
  const [file, setFile] = useState<FsFile | null>(null)
  const [filePath, setFilePath] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const generation = useRef(0)

  const listDir = useCallback(
    async (path: string) => {
      const id = ++generation.current
      setLoading(true)
      setError('')
      try {
        const next = await rpc<FsEntry[]>('fs.list', { sessionID, ...(path ? { path } : {}) })
        if (id !== generation.current) return
        const sorted = [...(Array.isArray(next) ? next : [])].sort((a, b) =>
          a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1,
        )
        setEntries(sorted)
      } catch (caught) {
        if (id === generation.current) {
          setError(errorText(caught))
          setEntries([])
        }
      } finally {
        if (id === generation.current) setLoading(false)
      }
    },
    [rpc, sessionID],
  )

  const readFile = useCallback(
    async (path: string) => {
      const id = ++generation.current
      setFilePath(path)
      setFile(null)
      setLoading(true)
      setError('')
      try {
        const next = await rpc<FsFile>('fs.read', { sessionID, path })
        if (id === generation.current) setFile(next)
      } catch (caught) {
        if (id === generation.current) setError(errorText(caught))
      } finally {
        if (id === generation.current) setLoading(false)
      }
    },
    [rpc, sessionID],
  )

  useEffect(() => {
    setDir('')
    setFile(null)
    setFilePath('')
  }, [sessionID])

  useEffect(() => {
    if (!filePath) void listDir(dir)
  }, [dir, filePath, listDir])

  useEffect(() => {
    if (!openPath) return
    const index = openPath.lastIndexOf('/')
    setDir(index < 0 ? '' : openPath.slice(0, index))
    void readFile(openPath)
    onOpened()
  }, [openPath, readFile, onOpened])

  const crumbs = (filePath || dir).split('/').filter(Boolean)

  return (
    <div className="osb-files">
      <nav className="osb-sp-crumbs" aria-label="Folder">
        <button
          type="button"
          className="osb-sp-crumb"
          title="Session folder"
          aria-label="Session folder"
          onClick={() => {
            setFile(null)
            setFilePath('')
            setDir('')
          }}
        >
          <LuHouse {...ICON_SMALL} />
        </button>
        {crumbs.map((part, index) => {
          const path = crumbs.slice(0, index + 1).join('/')
          const isFile = !!filePath && index === crumbs.length - 1
          return (
            <span key={path} className="osb-sp-crumb-wrap">
              <span className="osb-crumb-sep">/</span>
              <button
                type="button"
                className={'osb-sp-crumb' + (index === crumbs.length - 1 ? ' is-current' : '')}
                disabled={isFile}
                onClick={() => {
                  setFile(null)
                  setFilePath('')
                  setDir(path)
                }}
              >
                {part}
              </button>
            </span>
          )
        })}
        {loading ? <Spinner /> : null}
      </nav>

      {error ? <div className="osb-sp-error">{error}</div> : null}

      {filePath ? (
        file ? (
          <FileViewer file={file} />
        ) : loading ? (
          <div className="osb-sp-wait">
            <Spinner /> Opening…
          </div>
        ) : null
      ) : entries === null ? (
        <div className="osb-sp-wait">
          <Spinner /> Loading…
        </div>
      ) : entries.length === 0 && !error ? (
        <div className="osb-sp-empty">This folder is empty.</div>
      ) : (
        <ul className="osb-fs-list">
          {entries.map((entry) => (
            <li key={entry.path}>
              <button
                type="button"
                className="osb-fs-item"
                onClick={() => (entry.type === 'directory' ? setDir(entry.path) : void readFile(entry.path))}
              >
                {entry.type === 'directory' ? (
                  <LuFolder {...ICON_SMALL} />
                ) : (
                  <LuFile {...ICON_SMALL} />
                )}
                <span className="osb-ellipsis">{entry.name}</span>
                {entry.type === 'directory' ? (
                  <LuChevronRight {...ICON_SMALL} className="osb-ico osb-fs-chev" />
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/* ---------- panel ---------- */

export function SessionSidePanel({
  clientId,
  sessionID,
  rpc,
  live: isLive,
  drawer,
  onClose,
  showPath,
  onShowPath,
}: {
  clientId: string
  sessionID: string
  rpc: Rpc
  /** Live events arrive for this session (refresh on file changes). */
  live: boolean
  /** Shown as an overlay drawer (narrow screens). */
  drawer: boolean
  onClose: () => void
  /** A workspace file to open in Files, such as one the agent showed with the browser. */
  showPath?: string | null
  /** Called once `showPath` has been opened. */
  onShowPath?: () => void
}) {
  const [tab, setTab] = useState<SidePanelTab>('changes')
  const [openPath, setOpenPath] = useState<string | null>(null)
  const opened = useCallback(() => setOpenPath(null), [])
  useEffect(() => {
    if (!showPath) return
    setOpenPath(showPath)
    setTab('files')
    onShowPath?.()
  }, [showPath, onShowPath])
  const [filesSeen, setFilesSeen] = useState(false)
  useEffect(() => {
    if (tab === 'files') setFilesSeen(true)
  }, [tab])

  useEffect(() => {
    if (!drawer) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [drawer, onClose])

  return (
    <>
      {drawer ? <button type="button" className="osb-sp-scrim" aria-label="Close panel" onClick={onClose} /> : null}
      <aside className={'osb-sp' + (drawer ? ' is-drawer' : '')} aria-label="Changes and files">
        <div className="osb-sp-head">
          <div className="osb-seg osb-sp-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'changes'}
              className={tab === 'changes' ? 'is-on' : ''}
              onClick={() => setTab('changes')}
            >
              Changes
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'files'}
              className={tab === 'files' ? 'is-on' : ''}
              onClick={() => setTab('files')}
            >
              Files
            </button>
          </div>
          <button type="button" className="osb-pop-close" aria-label="Close panel" onClick={onClose}>
            <LuX {...ICON_SMALL} />
          </button>
        </div>
        <div className="osb-sp-body">
          <div hidden={tab !== 'changes'} className="osb-sp-pane">
            <ChangesTab
              rpc={rpc}
              sessionID={sessionID}
              live={isLive}
              clientId={clientId}
              onOpenFile={(path) => {
                setOpenPath(path)
                setTab('files')
              }}
            />
          </div>
          {/* Files loads on first view only. */}
          {filesSeen ? (
            <div hidden={tab !== 'files'} className="osb-sp-pane">
              <FilesTab rpc={rpc} sessionID={sessionID} openPath={openPath} onOpened={opened} />
            </div>
          ) : null}
        </div>
      </aside>
    </>
  )
}
