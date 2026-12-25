import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { LuChevronDown, LuChevronRight, LuList, LuPlus, LuSearch } from 'react-icons/lu'
import { letterOf } from './format'
import type { AddProjectResult, Project } from './types'
import { ICON_SMALL } from './ui'
import { AddProjectForm } from './views'
import { OpenProjectDialog } from './OpenProject'

/** What a draft (not yet created) session needs from the page around it. */
export type DraftInfo = {
  directory: string
  projects: Project[]
  canPickDirectory: boolean
  canAdd: boolean
  canCreate: boolean
  onDirectory: (directory: string) => void
  onAddProject: (directory: string, create?: boolean) => Promise<AddProjectResult>
  /** RPC on the client; with `canBrowse` it powers the Open project dialog (fs.dirs, fs.mkdir). */
  rpc?: <T>(method: string, params?: Record<string, unknown>) => Promise<T>
  /** Plugin 0.2.110+: folder explorer instead of the typed-path form. */
  canBrowse?: boolean
  /** Shown under the dialog title. */
  clientName?: string
}

const FIRST = 14

const nameOf = (directory: string) =>
  directory.split(/[\\/]/).filter(Boolean).pop() || directory

/** OpenCode Desktop's project picker: search, recent projects, Add project at the bottom. */
export function ProjectPicker({
  draft,
  onClose,
}: {
  draft: DraftInfo
  onClose: () => void
}) {
  const [query, setQuery] = useState('')
  const [all, setAll] = useState(false)
  const [adding, setAdding] = useState(false)
  const [index, setIndex] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLUListElement>(null)

  useEffect(() => {
    input.current?.focus()
  }, [adding])

  const matching = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return draft.projects.filter(
      (p) => !needle || `${p.name} ${p.directory}`.toLowerCase().includes(needle),
    )
  }, [draft.projects, query])
  const shown = all || query ? matching : matching.slice(0, FIRST)
  const hidden = matching.length - shown.length

  useEffect(() => setIndex(0), [query, all])
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-index="${index}"]`)?.scrollIntoView({
      block: 'nearest',
    })
  }, [index])

  const choose = (project: Project) => {
    draft.onDirectory(project.directory)
    onClose()
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      if (adding) setAdding(false)
      else onClose()
    } else if (adding) {
      return
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      setIndex((i) => Math.min(i + 1, shown.length - 1))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setIndex((i) => Math.max(i - 1, 0))
    } else if (event.key === 'Enter' && shown[index]) {
      event.preventDefault()
      choose(shown[index])
    } else if (event.key.toLowerCase() === 'o' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      if (draft.canAdd) setAdding(true)
    }
  }

  // Plugin 0.2.110+: OpenCode Desktop's Open project dialog replaces the picker while it is open.
  if (adding && draft.canBrowse && draft.rpc) {
    return (
      <OpenProjectDialog
        rpc={draft.rpc}
        clientName={draft.clientName}
        projects={draft.projects}
        onAddProject={(directory) => draft.onAddProject(directory)}
        onPickProject={(project) => {
          setAdding(false)
          choose(project)
        }}
        onClose={() => setAdding(false)}
      />
    )
  }

  return (
    <>
      <button type="button" className="osb-pp-scrim" aria-label="Close" onClick={onClose} />
      <div className="osb-pp" role="dialog" aria-label="Choose a project" onKeyDown={onKeyDown}>
        {adding ? (
          <div className="osb-pp-add">
            <div className="osb-pp-add-head">Add project</div>
            <AddProjectForm
              busy={false}
              canCreate={draft.canCreate}
              onAdd={draft.onAddProject}
              onDone={(project) => {
                setAdding(false)
                choose(project)
              }}
            />
            <button type="button" className="osb-text-action" onClick={() => setAdding(false)}>
              Back to projects
            </button>
          </div>
        ) : (
          <>
            <label className="osb-pp-search">
              <LuSearch {...ICON_SMALL} />
              <input
                ref={input}
                placeholder="Search projects"
                aria-label="Search projects"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <ul className="osb-pp-list" ref={list} role="listbox">
              {shown.length === 0 ? (
                <li className="osb-pp-empty">No projects match.</li>
              ) : (
                shown.map((project, i) => (
                  <li key={project.id}>
                    <button
                      type="button"
                      role="option"
                      data-index={i}
                      aria-selected={project.directory === draft.directory}
                      className={
                        'osb-pp-row' +
                        (i === index ? ' is-active' : '') +
                        (project.directory === draft.directory ? ' is-current' : '')
                      }
                      onMouseEnter={() => setIndex(i)}
                      onClick={() => choose(project)}
                    >
                      <span className="osb-pp-tile">
                        {letterOf(project.name || nameOf(project.directory))}
                      </span>
                      <span className="osb-pp-name">{project.name || nameOf(project.directory)}</span>
                      <span className="osb-pp-path osb-ellipsis">{project.directory}</span>
                    </button>
                  </li>
                ))
              )}
              {hidden > 0 ? (
                <li>
                  <button type="button" className="osb-pp-row" onClick={() => setAll(true)}>
                    <span className="osb-pp-tile is-plain">
                      <LuList {...ICON_SMALL} />
                    </span>
                    <span className="osb-pp-name">Other projects</span>
                    <span className="osb-pp-count">{hidden}</span>
                    <LuChevronRight {...ICON_SMALL} className="osb-ico osb-pp-chev" />
                  </button>
                </li>
              ) : null}
            </ul>
            <button
              type="button"
              className="osb-pp-row osb-pp-foot"
              disabled={!draft.canAdd}
              title={draft.canAdd ? undefined : 'Not available on this client'}
              onClick={() => setAdding(true)}
            >
              <span className="osb-pp-tile is-plain">
                <LuPlus {...ICON_SMALL} />
              </span>
              <span className="osb-pp-name">Add project</span>
              <span className="osb-pp-keys">
                <kbd className="osb-kbd">Ctrl</kbd>
                <kbd className="osb-kbd">O</kbd>
              </span>
            </button>
          </>
        )}
      </div>
    </>
  )
}

/** The row under a draft's composer: project chip on the left, folder on the right. */
export function DraftBar({ draft }: { draft: DraftInfo }) {
  const [open, setOpen] = useState(false)
  if (!draft.canPickDirectory) return null
  const project = draft.projects.find((p) => p.directory === draft.directory)
  const name = project?.name || (draft.directory ? nameOf(draft.directory) : 'Choose a project')
  return (
    <div className="osb-draft-bar">
      <button
        type="button"
        className="osb-draft-chip"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <span className="osb-pp-tile is-small">{letterOf(name)}</span>
        <span className="osb-ellipsis">{name}</span>
        <LuChevronDown {...ICON_SMALL} />
      </button>
      <span className="osb-draft-path osb-ellipsis" title={draft.directory}>
        {draft.directory}
      </span>
      {open ? <ProjectPicker draft={draft} onClose={() => setOpen(false)} /> : null}
    </div>
  )
}
