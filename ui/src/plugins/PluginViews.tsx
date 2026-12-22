import { useEffect, useState } from 'react'
import { LuPlug, LuRefreshCw, LuX } from 'react-icons/lu'
import { Btn, Empty, ICON_SMALL, Notice, Page, Spinner, Tag } from '../ui'
import { usePlugins, type GuiState, type PluginListEntry } from './PluginHost'
import { PluginTree } from './Renderer'
import type { SlotName } from './protocol'

/* ---------- slot outlet ---------- */

/** Renders every plugin contribution for one place in the shell. Renders nothing when empty. */
export function PluginSlot({ name, className }: { name: SlotName; className?: string }) {
  const plugins = usePlugins()
  const entries = plugins.slotsAt(name)
  if (entries.length === 0) return null

  return (
    <div
      className={
        'osb-pl-slot osb-pl-slot-' + name.replace('.', '-') + (className ? ' ' + className : '')
      }
    >
      {entries.map((entry) => {
        const tree = entry.runtime.trees.get(entry.key)
        if (!tree) return null
        return (
          <div
            key={`${entry.runtime.bundle.id}:${entry.key}`}
            className="osb-pl-slot-item"
            data-plugin={entry.runtime.bundle.id}
          >
            <PluginTree
              tree={tree}
              emit={(handler, event) => entry.runtime.emit(entry.key, handler, event)}
            />
          </div>
        )
      })}
    </div>
  )
}

/* ---------- dialog ---------- */

export function PluginDialog() {
  const plugins = usePlugins()
  const dialog = plugins.dialog

  useEffect(() => {
    if (!dialog) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') plugins.closeDialog()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [dialog, plugins])

  if (!dialog) return null
  const key = `dialog:${dialog.id}`
  const tree = dialog.runtime.trees.get(key)
  const size =
    dialog.size === 'large' || dialog.size === 'x-large'
      ? 'large'
      : dialog.size === 'small'
        ? 'small'
        : 'normal'

  return (
    <>
      <div className="osb-pop-backdrop osb-pop-backdrop-center" onMouseDown={plugins.closeDialog} />
      <div
        className={'osb-pop osb-pop-center osb-pl-dialog osb-pl-dialog-' + size}
        role="dialog"
        aria-modal="true"
        aria-label={dialog.title ?? dialog.runtime.name}
      >
        <div className="osb-pop-head">
          <span className="osb-ellipsis">
            {dialog.title ?? dialog.id}
            <span className="osb-pl-dialog-source"> · {dialog.runtime.name}</span>
          </span>
          <button
            type="button"
            className="osb-pop-close"
            aria-label="Close"
            onClick={plugins.closeDialog}
          >
            <LuX {...ICON_SMALL} />
          </button>
        </div>
        <div className="osb-pl-dialog-body">
          {tree ? (
            <PluginTree
              tree={tree}
              emit={(handler, event) => dialog.runtime.emit(key, handler, event)}
            />
          ) : (
            <p className="osb-card-wait">
              <Spinner /> Loading…
            </p>
          )}
        </div>
      </div>
    </>
  )
}

/* ---------- plugins page ---------- */

function FeatureTags({ entry }: { entry: PluginListEntry }) {
  const features = Object.entries(entry.features).filter(([, on]) => on)
  return (
    <span className="osb-pl-features">
      {features.length === 0 ? <Tag>no features</Tag> : null}
      {features.map(([name]) => (
        <Tag key={name} tone={name === 'gui' ? 'ok' : 'neutral'}>
          {name}
        </Tag>
      ))}
    </span>
  )
}

function statusTone(status: GuiState['status']): 'ok' | 'bad' | 'warn' | 'neutral' {
  if (status === 'running') return 'ok'
  if (status === 'failed') return 'bad'
  if (status === 'loading') return 'warn'
  return 'neutral'
}

function GuiRow({ gui }: { gui: GuiState }) {
  const plugins = usePlugins()
  const [showLogs, setShowLogs] = useState(false)
  const on = plugins.isEnabled(gui.id)

  return (
    <div className="osb-pl-gui">
      <div className="osb-pl-gui-head">
        <div className="osb-pl-gui-name">
          <strong className="osb-ellipsis">{gui.name}</strong>
          {gui.version ? <span className="osb-muted">v{gui.version}</span> : null}
          <Tag tone={statusTone(gui.status)}>
            {gui.status === 'loading' ? 'loading' : gui.status}
          </Tag>
        </div>
        <label
          className="osb-switch"
          title={on ? 'Turn off in this browser' : 'Turn on in this browser'}
        >
          <input
            type="checkbox"
            role="switch"
            checked={on}
            aria-label={`Run ${gui.name} in this browser`}
            onChange={() => plugins.setEnabled(gui.id, !on)}
          />
          <span className="osb-switch-track" aria-hidden />
        </label>
      </div>
      {gui.description ? <p className="osb-hint">{gui.description}</p> : null}
      <div className="osb-pl-gui-meta">
        <span>{gui.slots} slots</span>
        <span>{gui.commands} commands</span>
        {gui.capabilities.length ? <span>capabilities: {gui.capabilities.join(', ')}</span> : null}
      </div>
      {gui.error ? <p className="osb-field-error osb-wrap">{gui.error}</p> : null}
      {gui.logs.length ? (
        <>
          <button type="button" className="osb-text-action" onClick={() => setShowLogs(!showLogs)}>
            {showLogs ? 'Hide' : 'Show'} console ({gui.logs.length})
          </button>
          {showLogs ? (
            <pre className="osb-tool-out">
              {gui.logs
                .slice(-50)
                .map((line) => `[${line.level}] ${line.text}`)
                .join('\n')}
            </pre>
          ) : null}
        </>
      ) : null}
    </div>
  )
}

export function PluginsPage({ clientName, online }: { clientName: string; online: boolean }) {
  const plugins = usePlugins()

  return (
    <Page title="Plugins" hint={`OpenCode plugins installed on ${clientName || 'this client'}.`}>
      {!online ? (
        <Notice tone="warning">The client is offline. Plugins load once it reconnects.</Notice>
      ) : null}
      {plugins.listError ? <Notice tone="error">{plugins.listError}</Notice> : null}

      <Notice tone="info" title="What runs where">
        GUI plugins run here in an isolated sandbox, one per plugin, and can only call their own
        plugin on the client. Server plugin commands already appear in the / menu. TUI-only commands
        run inside the terminal UI and cannot be triggered remotely.
      </Notice>

      <div className="osb-inline">
        <Btn
          variant="outline"
          icon={plugins.loading ? <Spinner /> : <LuRefreshCw {...ICON_SMALL} />}
          disabled={!online || plugins.loading}
          onClick={plugins.reload}
        >
          Reload plugins
        </Btn>
      </div>

      {plugins.gui.length ? (
        <section className="osb-block">
          <div className="osb-block-head">
            <h2>GUI plugins</h2>
            <p>Turning one off only affects this browser.</p>
          </div>
          <div className="osb-stack">
            {plugins.gui.map((gui) => (
              <GuiRow key={gui.id} gui={gui} />
            ))}
          </div>
        </section>
      ) : null}

      <section className="osb-block">
        <div className="osb-block-head">
          <h2>All plugins</h2>
        </div>
        {plugins.list.length === 0 ? (
          <Empty>
            {plugins.loading
              ? 'Loading plugins…'
              : online
                ? 'No plugins reported by this client.'
                : 'Not available while offline.'}
          </Empty>
        ) : (
          <ul className="osb-list">
            {plugins.list.map((entry) => (
              <li key={entry.id} className="osb-item">
                <div className="osb-item-main">
                  <div className="osb-item-title">
                    <LuPlug {...ICON_SMALL} />
                    <strong className="osb-ellipsis">{entry.id}</strong>
                    <Tag tone={entry.status === 'active' ? 'ok' : 'bad'}>{entry.status}</Tag>
                  </div>
                  <div className="osb-item-sub osb-wrap">
                    {entry.source}
                    {entry.version ? ` · v${entry.version}` : ''}
                    {entry.target ? ` · ${entry.target}` : ''}
                  </div>
                  {entry.error ? <p className="osb-field-error osb-wrap">{entry.error}</p> : null}
                </div>
                <FeatureTags entry={entry} />
              </li>
            ))}
          </ul>
        )}
      </section>
    </Page>
  )
}
