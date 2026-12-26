import { useState } from 'react'
import {
  LuArchive,
  LuArrowRightLeft,
  LuExternalLink,
  LuFolderInput,
  LuTrash2,
} from 'react-icons/lu'
import { useContextMenu, type MenuItem } from './ContextMenu'
import { atLeast, inProject, projectFor, shortId } from './format'
import { OpenProjectDialog } from './OpenProject'
import type { Client, ManagerViewProps, Project } from './types'

/** `fs.dirs` (folder browser) arrived in plugin 0.2.110. */
const BROWSE_VERSION = '0.2.110'
import { Btn, ICON_SMALL, Picker, Popup, Spinner, type PickItem } from './ui'

/** The session a menu was opened on. `directory` may be unknown for tabs of another client. */
export type MenuSession = { id: string; clientId: string; title: string; directory?: string }

type Step =
  | null
  | { kind: 'delete'; session: MenuSession; busy?: boolean }
  | { kind: 'project'; session: MenuSession; projects: Project[] | null; error?: string }
  | { kind: 'client'; session: MenuSession }
  | { kind: 'target'; session: MenuSession; to: Client; projects: Project[] | null; error?: string }
  | {
      kind: 'moving'
      session: MenuSession
      to: Client
      directory: string
      error?: string
      progress?: string
    }

type Props = Pick<
  ManagerViewProps,
  | 'clients'
  | 'projects'
  | 'selectedClient'
  | 'onSessionDelete'
  | 'onSessionArchive'
  | 'onSessionMove'
  | 'onSessionTransfer'
  | 'onClientProjects'
  | 'onClientRpc'
> & {
  onOpen: (session: MenuSession) => void
  /** The session is gone from its client (deleted, archived or moved away). */
  onGone: (session: MenuSession) => void
  /** Moved to another client: same id, new owner. */
  onMoved: (session: MenuSession, to: string, id: string) => void
}

/** Clients that can run the transfer (OpenCode API relay, plugin 0.2.104+). */
const canTransfer = (client: Client | undefined) =>
  !!client?.online && atLeast(client.plugin_version, '0.2.104')

/**
 * Right-click / press-and-hold menu for session rows: open, move to another project,
 * move to another client, archive, delete. `bind(session)` goes on the row.
 */
export function useSessionMenu(props: Props) {
  const { clients, projects, selectedClient } = props
  const menu = useContextMenu()
  const [step, setStep] = useState<Step>(null)
  const close = () => setStep(null)
  const titleOf = (s: MenuSession) => s.title || 'Untitled'

  const loadProjects = async (clientId: string): Promise<Project[]> => {
    if (clientId === selectedClient && projects.length) return projects
    if (!props.onClientProjects) return []
    return props.onClientProjects(clientId)
  }

  const openProjectStep = (session: MenuSession) => {
    setStep({
      kind: 'project',
      session,
      projects: session.clientId === selectedClient && projects.length ? projects : null,
    })
    if (session.clientId !== selectedClient || !projects.length) {
      loadProjects(session.clientId)
        .then((list) =>
          setStep((s) =>
            s?.kind === 'project' && s.session.id === session.id ? { ...s, projects: list } : s,
          ),
        )
        .catch((caught) =>
          setStep((s) =>
            s?.kind === 'project'
              ? { ...s, projects: [], error: String((caught as Error)?.message ?? caught) }
              : s,
          ),
        )
    }
  }

  const openTargetStep = (session: MenuSession, to: Client) => {
    setStep({ kind: 'target', session, to, projects: null })
    loadProjects(to.id)
      .then((list) =>
        setStep((s) => (s?.kind === 'target' && s.to.id === to.id ? { ...s, projects: list } : s)),
      )
      .catch((caught) =>
        setStep((s) =>
          s?.kind === 'target'
            ? { ...s, projects: [], error: String((caught as Error)?.message ?? caught) }
            : s,
        ),
      )
  }

  const transfer = async (session: MenuSession, to: Client, directory: string) => {
    setStep({ kind: 'moving', session, to, directory })
    try {
      const label = {
        list: 'Finding child sessions',
        export: 'Exporting',
        import: 'Importing',
        delete: 'Removing the original',
      }
      const id = await props.onSessionTransfer!(
        session.clientId,
        session.id,
        to.id,
        directory,
        (p) => {
          const progress = p.step === 'list' ? label.list : `${label[p.step]} ${p.done}/${p.total}`
          setStep((s) => (s?.kind === 'moving' && !s.error ? { ...s, progress } : s))
        },
      )
      setStep(null)
      props.onMoved(session, to.id, id)
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught)
      setStep((s) => (s?.kind === 'moving' ? { ...s, error: message } : s))
    }
  }

  const items = (session: MenuSession): MenuItem[] => {
    const owner = clients.find((c) => c.id === session.clientId)
    const online = !!owner?.online
    const otherClients = clients.filter((c) => c.id !== session.clientId && canTransfer(c))
    return [
      {
        id: 'open',
        label: 'Open',
        icon: <LuExternalLink {...ICON_SMALL} />,
        onSelect: () => props.onOpen(session),
      },
      { id: 'sep-1', separator: true },
      {
        id: 'move-project',
        label: 'Move to project…',
        icon: <LuFolderInput {...ICON_SMALL} />,
        disabled: !online || !props.onSessionMove,
        onSelect: () => openProjectStep(session),
      },
      {
        id: 'move-client',
        label: 'Move to another client…',
        icon: <LuArrowRightLeft {...ICON_SMALL} />,
        disabled: !canTransfer(owner) || !otherClients.length || !props.onSessionTransfer,
        hint: !otherClients.length ? 'none online' : undefined,
        onSelect: () => setStep({ kind: 'client', session }),
      },
      ...(props.onSessionArchive && atLeast(owner?.plugin_version, '0.2.104')
        ? [
            {
              id: 'archive',
              label: 'Archive',
              icon: <LuArchive {...ICON_SMALL} />,
              disabled: !online,
              onSelect: () =>
                void props.onSessionArchive!(session.clientId, session.id).then((ok) => {
                  if (ok) props.onGone(session)
                }),
            },
          ]
        : []),
      { id: 'sep-2', separator: true },
      {
        id: 'delete',
        label: 'Delete…',
        icon: <LuTrash2 {...ICON_SMALL} />,
        danger: true,
        disabled: !online || !props.onSessionDelete,
        onSelect: () => setStep({ kind: 'delete', session }),
      },
    ]
  }

  const bind = (session: MenuSession) => menu.bind(() => items(session), titleOf(session))
  /** Opens one dialog directly (the session page's own menu). */
  const start = (kind: 'project' | 'client' | 'delete', session: MenuSession) => {
    if (kind === 'project') openProjectStep(session)
    else setStep({ kind, session })
  }

  /** Plugin 0.2.110+ lists folders (`fs.dirs`): pick any folder, projects become shortcuts. */
  const browsable = (clientId: string) => {
    const client = clients.find((c) => c.id === clientId)
    return !!props.onClientRpc && !!client?.online && atLeast(client.plugin_version, BROWSE_VERSION)
  }

  let dialog = null
  if (step?.kind === 'delete') {
    const { session } = step
    dialog = (
      <Popup placement="center" title="Delete session" onClose={close} className="osb-smenu-dialog">
        <div className="osb-smenu-body">
          <p className="osb-wrap">
            Delete <strong>{titleOf(session)}</strong> and its child sessions? This can't be undone.
          </p>
          <div className="osb-item-actions">
            <Btn size="sm" variant="ghost" onClick={close}>
              Cancel
            </Btn>
            <Btn
              size="sm"
              variant="danger"
              autoFocus
              loading={step.busy}
              onClick={() => {
                setStep({ ...step, busy: true })
                void props.onSessionDelete!(session.clientId, session.id).then((ok) => {
                  setStep(null)
                  if (ok) props.onGone(session)
                })
              }}
            >
              Delete
            </Btn>
          </div>
        </div>
      </Popup>
    )
  } else if (step?.kind === 'project' && step.projects && browsable(step.session.clientId)) {
    const { session } = step
    const owner = clients.find((c) => c.id === session.clientId)
    dialog = (
      <OpenProjectDialog
        rpc={(method, params) => props.onClientRpc!(session.clientId, method, params)}
        title={`Move "${titleOf(session)}" to folder`}
        selectLabel="Move here"
        clientName={owner?.name}
        projects={step.projects}
        startPath={session.directory}
        currentDirectory={session.directory}
        onSelectDirectory={(directory) => {
          close()
          void props.onSessionMove!(session.clientId, session.id, directory)
        }}
        onClose={close}
      />
    )
  } else if (step?.kind === 'target' && step.projects && browsable(step.to.id)) {
    const { session, to } = step
    dialog = (
      <OpenProjectDialog
        rpc={(method, params) => props.onClientRpc!(to.id, method, params)}
        title={`Move "${titleOf(session)}" to a folder on ${to.name || shortId(to.id)}`}
        selectLabel="Move here"
        clientName={to.name}
        projects={step.projects}
        startPath={to.location || undefined}
        onSelectDirectory={(directory) => void transfer(session, to, directory)}
        onClose={close}
      />
    )
  } else if (step?.kind === 'project') {
    const { session } = step
    const current = projectFor(session, step.projects ?? [])
    const list: PickItem[] = (step.projects ?? []).map((project) => ({
      id: project.id,
      label: `${project.name} ${project.directory}`,
      title:
        project.name || project.directory.split(/[\\/]/).filter(Boolean).pop() || project.directory,
      description: project.directory,
      active: current?.id === project.id,
      disabled:
        !!session.directory && inProject(session.directory, project) && current?.id === project.id,
      right: current?.id === project.id ? <span className="osb-muted">current</span> : undefined,
      onSelect: () => {
        close()
        void props.onSessionMove!(session.clientId, session.id, project.directory)
      },
    }))
    dialog = step.projects ? (
      <Picker
        title={`Move "${titleOf(session)}" to project`}
        placement="center"
        items={list}
        placeholder="Search projects"
        empty={step.error || 'No projects on this client. Open a folder there first.'}
        onClose={close}
      />
    ) : (
      <Loading title="Move to project" onClose={close} />
    )
  } else if (step?.kind === 'client') {
    const { session } = step
    const list: PickItem[] = clients
      .filter((c) => c.id !== session.clientId)
      .map((c) => ({
        id: c.id,
        label: `${c.name} ${c.id} ${c.location}`,
        title: c.name || shortId(c.id),
        description: c.location || undefined,
        disabled: !canTransfer(c),
        right: !c.online ? (
          <span className="osb-muted">offline</span>
        ) : !canTransfer(c) ? (
          <span className="osb-muted">update plugin</span>
        ) : undefined,
        onSelect: () => openTargetStep(session, c),
      }))
    dialog = (
      <Picker
        title={`Move "${titleOf(session)}" to client`}
        placement="center"
        items={list}
        searchable={list.length > 6}
        placeholder="Search clients"
        empty="No other clients"
        onClose={close}
      />
    )
  } else if (step?.kind === 'target') {
    const { session, to } = step
    const list: PickItem[] = (step.projects ?? []).map((project) => ({
      id: project.id,
      label: `${project.name} ${project.directory}`,
      title:
        project.name || project.directory.split(/[\\/]/).filter(Boolean).pop() || project.directory,
      description: project.directory,
      onSelect: () => void transfer(session, to, project.directory),
    }))
    if (to.location && !(step.projects ?? []).some((p) => p.directory === to.location)) {
      list.push({
        id: 'client-home',
        label: `home ${to.location}`,
        title: 'Client folder',
        description: to.location,
        onSelect: () => void transfer(session, to, to.location),
      })
    }
    dialog = step.projects ? (
      <Picker
        title={`Project on ${to.name || shortId(to.id)}`}
        placement="center"
        items={list}
        placeholder="Search projects"
        empty={step.error || 'No projects on that client. Open a folder there first.'}
        onClose={close}
      />
    ) : (
      <Loading title={`Project on ${to.name || shortId(to.id)}`} onClose={close} />
    )
  } else if (step?.kind === 'moving') {
    const { session, to, directory, error } = step
    dialog = (
      <Popup
        placement="center"
        title="Move session"
        onClose={error ? close : () => undefined}
        className="osb-smenu-dialog"
      >
        <div className="osb-smenu-body">
          {error ? (
            <>
              <p className="osb-msg-error osb-wrap">{error}</p>
              <div className="osb-item-actions">
                <Btn size="sm" variant="ghost" onClick={close}>
                  Close
                </Btn>
              </div>
            </>
          ) : (
            <p className="osb-wrap osb-smenu-progress">
              <Spinner /> Moving <strong>{titleOf(session)}</strong> to {to.name || shortId(to.id)}{' '}
              · <span className="osb-muted">{directory}</span>
              {step.progress ? (
                <>
                  <br />
                  <span className="osb-muted">{step.progress}</span>
                </>
              ) : null}
            </p>
          )}
        </div>
      </Popup>
    )
  }

  const element = (
    <>
      {menu.menu}
      {dialog}
    </>
  )
  const canMoveToClient = (clientId: string) =>
    !!props.onSessionTransfer &&
    canTransfer(clients.find((c) => c.id === clientId)) &&
    clients.some((c) => c.id !== clientId && canTransfer(c))
  return { bind, start, canMoveToClient, element }
}

function Loading({ title, onClose }: { title: string; onClose: () => void }) {
  return (
    <Popup placement="center" title={title} onClose={onClose} className="osb-smenu-dialog">
      <div className="osb-smenu-body">
        <p className="osb-smenu-progress">
          <Spinner /> Loading projects…
        </p>
      </div>
    </Popup>
  )
}
