import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  LuChevronRight,
  LuCornerLeftUp,
  LuFolder,
  LuFolderPlus,
  LuX,
} from 'react-icons/lu'
import { letterOf } from './format'
import type { Project } from './types'
import { Btn, ICON_SMALL, Spinner } from './ui'
import './open-project.css'

type Rpc = <T>(method: string, params?: Record<string, unknown>) => Promise<T>

/** `fs.dirs` answer (plugin 0.2.110+). Directories only. */
export type DirListing = {
  path: string
  parent: string | null
  home: string
  separator: string
  roots: string[]
  entries: { name: string; path: string; hidden: boolean }[]
  truncated?: boolean
}

const nameOf = (directory: string) => directory.split(/[\\/]/).filter(Boolean).pop() || directory

/** Looks like an absolute path (or ~) on Windows or POSIX. */
function looksAbsolute(value: string) {
  return /^(~([\\/]|$)|\/|[A-Za-z]:[\\/]|\\\\)/.test(value)
}

function joinPath(base: string, name: string, separator: string) {
  return /[\\/]$/.test(base) ? base + name : base + separator + name
}

function within(path: string, base: string, separator: string) {
  if (!base) return false
  const a = path.toLowerCase()
  const b = base.toLowerCase().replace(/[\\/]+$/, '')
  return a === b || a.startsWith(b + separator.toLowerCase()) || a.startsWith(b + '/')
}

/** Same folder, ignoring case and trailing separators. */
function samePath(a: string, b: string) {
  const norm = (p: string) => p.replace(/[\\/]+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

type Crumb = { label: string; path: string }

/** Root, then `~` when inside home, then each folder. Every crumb is clickable. */
function crumbsFor(listing: DirListing): Crumb[] {
  const { path, home, separator, roots } = listing
  const root =
    [...roots].sort((a, b) => b.length - a.length).find((r) => path.toLowerCase().startsWith(r.toLowerCase())) ??
    (path.startsWith('/') ? '/' : path.slice(0, 3))
  const crumbs: Crumb[] = [{ label: root.replace(/\\/g, '/'), path: root }]
  let base = root
  let rest = path.slice(root.length)
  if (home && within(path, home, separator) && home.length > root.length) {
    crumbs.push({ label: '~', path: home })
    base = home
    rest = path.slice(home.length)
  }
  for (const segment of rest.split(/[\\/]/).filter(Boolean)) {
    base = joinPath(base, segment, separator)
    crumbs.push({ label: segment, path: base })
  }
  return crumbs
}

/** A valid single folder name for `fs.mkdir`. */
function folderNameError(name: string) {
  const value = name.trim()
  if (!value) return 'Enter a folder name'
  if (value === '.' || value === '..') return 'Choose another name'
  if (/[\\/:*?"<>|\0]/.test(value)) return 'A folder name cannot contain \\ / : * ? " < > |'
  return ''
}

/**
 * OpenCode Desktop's "Open project" dialog: a typed path with a folder explorer,
 * recent projects, breadcrumbs and "New folder". Needs plugin 0.2.110 (`fs.dirs`, `fs.mkdir`).
 */
export function OpenProjectDialog({
  rpc,
  clientName,
  projects,
  onAddProject,
  onPickProject,
  onSelectDirectory,
  title = 'Open project',
  selectLabel = 'Select folder',
  startPath,
  currentDirectory,
  onClose,
}: {
  rpc: Rpc
  clientName?: string
  projects: Project[]
  onAddProject?: (directory: string) => Promise<{ project: Project } | { error: string }>
  /** A project was chosen (an existing one, or the folder just added). */
  onPickProject?: (project: Project) => void
  /** Folder mode: any folder (or a recent project's folder) is the answer; nothing is added. */
  onSelectDirectory?: (directory: string) => void
  title?: string
  selectLabel?: string
  /** Folder shown first (falls back to home when it can't be opened). */
  startPath?: string
  /** Marked "current" in the recent list and not selectable. */
  currentDirectory?: string
  onClose: () => void
}) {
  const [listing, setListing] = useState<DirListing | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [input, setInput] = useState('')
  const [making, setMaking] = useState(false)
  const [folderName, setFolderName] = useState('')
  const [folderError, setFolderError] = useState('')
  const [busy, setBusy] = useState<'' | 'mkdir' | 'select'>('')
  const generation = useRef(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  /** True while the input holds what the user typed (not the folder we navigated to). */
  const typed = useRef(false)

  const expand = useCallback(
    (value: string) => {
      const home = listing?.home
      if (home && /^~([\\/]|$)/.test(value)) return home + value.slice(1)
      return value
    },
    [listing?.home],
  )

  const load = useCallback(
    async (path: string | undefined, opts: { quiet?: boolean; keepInput?: boolean; initial?: boolean } = {}) => {
      const id = ++generation.current
      if (!opts.quiet) {
        setLoading(true)
        setError('')
      }
      try {
        const next = await rpc<DirListing>('fs.dirs', path ? { path } : {})
        if (id !== generation.current) return null
        setListing(next)
        setError('')
        // The first listing never replaces a path the user typed while it loaded.
        if (!opts.keepInput && !(opts.initial && typed.current)) {
          typed.current = false
          setInput(next.path)
        }
        listRef.current?.scrollTo({ top: 0 })
        return next
      } catch (e) {
        if (id === generation.current && !opts.quiet) {
          setError(e instanceof Error ? e.message : 'Could not open that folder')
        }
        return null
      } finally {
        if (id === generation.current) setLoading(false)
      }
    },
    [rpc],
  )

  useEffect(() => {
    void (async () => {
      if (startPath) {
        const first = generation.current + 1
        if (await load(startPath, { quiet: true, initial: true })) return
        // Superseded by the user's own navigation: don't jump home over it.
        if (generation.current !== first) return
      }
      await load(undefined, { initial: true })
    })()
    window.setTimeout(() => inputRef.current?.focus(), 0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Typing or pasting an existing folder navigates there, quietly, once typing pauses.
  useEffect(() => {
    if (!typed.current) return
    const value = input.trim()
    if (!looksAbsolute(value)) return
    const timer = window.setTimeout(() => {
      void load(expand(value), { quiet: true, keepInput: true })
    }, 450)
    return () => window.clearTimeout(timer)
  }, [input, expand, load])

  const select = async (path: string) => {
    if (!path || busy) return
    if (onSelectDirectory) {
      if (currentDirectory && samePath(path, currentDirectory)) {
        setError('The session is already in this folder.')
        return
      }
      onSelectDirectory(path)
      return
    }
    setBusy('select')
    setError('')
    const existing = projects.find((p) => p.directory.toLowerCase() === path.toLowerCase())
    if (existing) {
      setBusy('')
      onPickProject?.(existing)
      return
    }
    if (!onAddProject) {
      setBusy('')
      return
    }
    const result = await onAddProject(path)
    setBusy('')
    if ('error' in result) setError(result.error)
    else onPickProject?.(result.project)
  }

  /** Enter in the path box: open what was typed, then select it. */
  const submitInput = async () => {
    const value = input.trim()
    if (!value) return
    if (listing && samePath(expand(value), listing.path)) {
      void select(listing.path)
      return
    }
    const next = await load(expand(value), { keepInput: true })
    if (next) void select(next.path)
  }

  const makeFolder = async () => {
    if (!listing || busy) return
    const problem = folderNameError(folderName)
    if (problem) {
      setFolderError(problem)
      return
    }
    setBusy('mkdir')
    setFolderError('')
    try {
      // A typed path that is not open yet is where the user means the folder to go.
      let base = listing
      const value = input.trim()
      if (typed.current && looksAbsolute(value) && !samePath(expand(value), listing.path)) {
        const opened = await load(expand(value), { keepInput: true })
        if (!opened) {
          setFolderError('Open an existing folder first')
          return
        }
        base = opened
      }
      const made = await rpc<{ path: string }>('fs.mkdir', {
        path: joinPath(base.path, folderName.trim(), base.separator),
      })
      setMaking(false)
      setFolderName('')
      await load(made.path)
    } catch (e) {
      setFolderError(e instanceof Error ? e.message : 'Could not create the folder')
    } finally {
      setBusy('')
    }
  }

  const entries = useMemo(() => {
    const list = [...(listing?.entries ?? [])]
    list.sort((a, b) =>
      a.hidden === b.hidden ? a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) : a.hidden ? 1 : -1,
    )
    return list
  }, [listing])
  const crumbs = useMemo(() => (listing ? crumbsFor(listing) : []), [listing])
  // Same folder can be listed twice (worktrees, case): show it once.
  const recent = useMemo(() => {
    const seen = new Set<string>()
    return projects
      .filter((p) => {
        const key = p.directory.replace(/[\\/]+$/, '').toLowerCase()
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      .slice(0, 8)
  }, [projects])

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (making) {
        setMaking(false)
        setFolderError('')
      } else onClose()
      return
    }
    // Arrow keys move between folder rows.
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const rows = Array.from(listRef.current?.querySelectorAll<HTMLElement>('.osb-op-row') ?? [])
      if (!rows.length) return
      const at = rows.indexOf(document.activeElement as HTMLElement)
      if (at < 0 && event.target !== inputRef.current) return
      event.preventDefault()
      const next = event.key === 'ArrowDown' ? Math.min(at + 1, rows.length - 1) : Math.max(at - 1, 0)
      rows[at < 0 ? 0 : next]?.focus()
    }
  }

  return (
    <>
      <button type="button" className="osb-op-scrim" aria-label="Close" tabIndex={-1} onClick={onClose} />
      <div className="osb-op" role="dialog" aria-modal="true" aria-labelledby="osb-op-title" onKeyDown={onKeyDown}>
        <header className="osb-op-head">
          <div className="osb-op-heading">
            <h2 id="osb-op-title" className="osb-ellipsis" title={title}>
              {title}
            </h2>
            {clientName ? <span className="osb-op-host osb-ellipsis">{clientName}</span> : null}
          </div>
          <button type="button" className="osb-op-x" aria-label="Close" onClick={onClose}>
            <LuX {...ICON_SMALL} />
          </button>
        </header>

        <form
          className="osb-op-pathbox"
          onSubmit={(e) => {
            e.preventDefault()
            void submitInput()
          }}
        >
          <input
            ref={inputRef}
            className="osb-op-input"
            aria-label="Folder path"
            placeholder="Type or paste a folder path"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            value={input}
            onChange={(e) => {
              typed.current = true
              setInput(e.target.value)
            }}
          />
          {input ? (
            <button
              type="button"
              className="osb-op-clear"
              aria-label="Clear path"
              onClick={() => {
                typed.current = true
                setInput('')
                inputRef.current?.focus()
              }}
            >
              <LuX {...ICON_SMALL} />
            </button>
          ) : null}
        </form>

        {recent.length ? (
          <div className="osb-op-chips" aria-label="Recent projects">
            {recent.map((project) => {
              const name = project.name || nameOf(project.directory)
              const isCurrent = !!currentDirectory && samePath(project.directory, currentDirectory)
              return (
                <button
                  key={project.id}
                  type="button"
                  className="osb-op-chip"
                  title={isCurrent ? `${project.directory} (current)` : project.directory}
                  disabled={isCurrent}
                  onClick={() => (onSelectDirectory ? onSelectDirectory(project.directory) : onPickProject?.(project))}
                >
                  <span className="osb-pp-tile is-small">{letterOf(name)}</span>
                  <span className="osb-ellipsis">{name}</span>
                </button>
              )
            })}
          </div>
        ) : null}

        <nav className="osb-op-crumbs" aria-label="Folder path">
          {crumbs.map((crumb, i) => (
            <span key={crumb.path + i} className="osb-op-crumbitem">
              {i ? <LuChevronRight {...ICON_SMALL} className="osb-ico osb-op-sep" /> : null}
              <button
                type="button"
                className={'osb-op-crumb' + (i === crumbs.length - 1 ? ' is-current' : '')}
                aria-current={i === crumbs.length - 1 ? 'location' : undefined}
                title={crumb.path}
                onClick={() => void load(crumb.path)}
              >
                {crumb.label}
              </button>
            </span>
          ))}
          {loading ? <Spinner /> : null}
        </nav>

        <ul className="osb-op-list" ref={listRef} aria-label="Folders" aria-busy={loading || undefined}>
          {listing?.parent ? (
            <li>
              <button type="button" className="osb-op-row is-up" onClick={() => void load(listing.parent!)}>
                <LuCornerLeftUp {...ICON_SMALL} />
                <span className="osb-op-name">..</span>
              </button>
            </li>
          ) : null}
          {entries.map((entry) => (
            <li key={entry.path}>
              <button
                type="button"
                className={'osb-op-row' + (entry.hidden ? ' is-hidden' : '')}
                title={entry.path}
                onClick={() => void load(entry.path)}
                onDoubleClick={() => void select(entry.path)}
              >
                <LuFolder {...ICON_SMALL} />
                <span className="osb-op-name">{entry.name}</span>
                <LuChevronRight {...ICON_SMALL} className="osb-ico osb-op-chev" />
              </button>
            </li>
          ))}
          {listing && !entries.length && !loading ? <li className="osb-op-empty">No folders here.</li> : null}
          {!listing && loading ? (
            <li className="osb-op-empty">
              <Spinner /> Loading folders
            </li>
          ) : null}
          {listing?.truncated ? <li className="osb-op-empty">Only the first folders are shown.</li> : null}
        </ul>

        {error ? (
          <p className="osb-op-error" role="alert">
            {error}
          </p>
        ) : null}

        {making ? (
          <form
            className="osb-op-mkdir"
            onSubmit={(e) => {
              e.preventDefault()
              void makeFolder()
            }}
          >
            <LuFolderPlus {...ICON_SMALL} />
            <input
              className="osb-op-mkdir-input"
              aria-label="New folder name"
              placeholder="New folder name"
              autoFocus
              spellCheck={false}
              value={folderName}
              disabled={busy === 'mkdir'}
              onChange={(e) => {
                setFolderName(e.target.value)
                setFolderError('')
              }}
            />
            <Btn size="xs" variant="primary" type="submit" loading={busy === 'mkdir'}>
              Create
            </Btn>
            <Btn
              size="xs"
              variant="ghost"
              disabled={busy === 'mkdir'}
              onClick={() => {
                setMaking(false)
                setFolderError('')
              }}
            >
              Cancel
            </Btn>
            {folderError ? <p className="osb-op-error is-inline">{folderError}</p> : null}
          </form>
        ) : null}

        <footer className="osb-op-foot">
          <span className="osb-op-current osb-ellipsis" title={listing?.path}>
            {listing?.path ?? ''}
          </span>
          <div className="osb-op-actions">
            <Btn
              size="xs"
              variant="ghost"
              className="osb-op-newfolder"
              icon={<LuFolderPlus {...ICON_SMALL} />}
              disabled={!listing || making || !!busy}
              onClick={() => {
                setMaking(true)
                setFolderName('')
                setFolderError('')
              }}
            >
              New folder
            </Btn>
            <span className="osb-op-gap" />
            <Btn size="xs" variant="outline" onClick={onClose}>
              Cancel
            </Btn>
            <Btn
              size="xs"
              variant="primary"
              className="osb-op-select"
              loading={busy === 'select'}
              disabled={!listing || loading || !!busy}
              onClick={() => {
                // A typed path wins over the folder listed below it.
                if (typed.current && input.trim()) void submitInput()
                else if (listing) void select(listing.path)
              }}
            >
              {selectLabel}
            </Btn>
          </div>
        </footer>
      </div>
    </>
  )
}
