import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { LuArrowUp, LuChevronDown, LuPlus, LuSquare } from 'react-icons/lu'
import { filterCommands, type SlashCommand } from './commands'
import type { Delivery } from './types'
import { PluginSlot } from './plugins/PluginViews'
import { ICON, ICON_SMALL, OptionList, StatusDot, type PickItem } from './ui'

const SLASH_ONLY = /^\/\S*$/

export type ComposerProps = {
  text: string
  onText: (value: string) => void
  placeholder: string
  /** No session, or the client is offline. */
  disabled: boolean
  /** A reply is being produced right now. */
  running: boolean
  /** A request from this composer is still in flight. */
  sending: boolean
  delivery: Delivery
  onDelivery: (value: Delivery) => void
  commands: SlashCommand[]
  onSubmit: () => void
  onStop: () => void
  onPickCommand: (command: SlashCommand) => void
  onPlus: () => void
  agentLabel: string
  modelLabel: string
  modelFree: boolean
  clientName: string
  clientOnline: boolean
  onAgentChip: () => void
  onModelChip: () => void
  /** Popups that anchor to the composer (plus menu, pickers). */
  popups?: ReactNode
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
}

export function Composer(props: ComposerProps) {
  const {
    text,
    onText,
    placeholder,
    disabled,
    running,
    sending,
    delivery,
    onDelivery,
    commands,
    onSubmit,
    onStop,
    onPickCommand,
    onPlus,
    agentLabel,
    modelLabel,
    modelFree,
    clientName,
    clientOnline,
    onAgentChip,
    onModelChip,
    popups,
    textareaRef,
  } = props

  const [dismissed, setDismissed] = useState(false)
  const [index, setIndex] = useState(0)
  const slashRef = useRef<HTMLDivElement>(null)

  const query = SLASH_ONLY.test(text) ? text.slice(1) : null
  const matches = useMemo(
    () => (query === null ? [] : filterCommands(commands, query)),
    [commands, query],
  )
  const menuOpen = !disabled && query !== null && !dismissed && matches.length > 0

  useEffect(() => {
    setIndex(0)
  }, [query])

  // Grow from one line to six, then scroll.
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const line = parseFloat(getComputedStyle(el).lineHeight) || 20
    el.style.height = Math.min(el.scrollHeight, line * 6 + 4) + 'px'
  }, [text, textareaRef])

  const items: PickItem[] = matches.map((command) => ({
    id: command.name,
    label: command.name,
    title: <strong className="osb-slash-name">/{command.name}</strong>,
    description: command.description,
    right: command.shortcut ? <kbd className="osb-kbd">{command.shortcut}</kbd> : undefined,
    onSelect: () => onPickCommand(command),
  }))

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return

    if (menuOpen) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setIndex((current) => (current + 1) % items.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setIndex((current) => (current - 1 + items.length) % items.length)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        if (event.key === 'Enter' && event.shiftKey) return
        event.preventDefault()
        items[Math.min(index, items.length - 1)]?.onSelect()
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setDismissed(true)
        return
      }
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      onSubmit()
    }
  }

  const stopMode = running && !text.trim()
  const canSend = !disabled && !sending && !!text.trim()

  return (
    <div className="osb-composer-wrap">
      {menuOpen ? (
        <div className="osb-slash" ref={slashRef} role="presentation">
          <div className="osb-slash-head">Commands</div>
          <OptionList
            items={items}
            index={index}
            onHover={setIndex}
            onPick={(item) => item.onSelect()}
          />
        </div>
      ) : null}

      {popups}

      <form
        className="osb-composer"
        onSubmit={(event) => {
          event.preventDefault()
          if (stopMode) onStop()
          else onSubmit()
        }}
      >
        <textarea
          ref={textareaRef}
          rows={1}
          placeholder={placeholder}
          aria-label="Message"
          aria-autocomplete="list"
          aria-expanded={menuOpen}
          enterKeyHint="send"
          disabled={disabled}
          value={text}
          onChange={(event) => {
            setDismissed(false)
            onText(event.target.value)
          }}
          onKeyDown={onKeyDown}
        />

        <div className="osb-composer-row">
          <button
            type="button"
            className="osb-composer-add"
            title="Commands, agent and model"
            aria-label="More actions"
            disabled={disabled}
            onClick={onPlus}
          >
            <LuPlus {...ICON} />
          </button>

          <div className="osb-chips">
            {agentLabel ? (
              <button
                type="button"
                className="osb-chip osb-chip-btn"
                title="Agent"
                disabled={disabled}
                onClick={onAgentChip}
              >
                <span className="osb-ellipsis">{agentLabel}</span>
                <LuChevronDown {...ICON_SMALL} />
              </button>
            ) : null}
            {modelLabel ? (
              <button
                type="button"
                className="osb-chip osb-chip-btn osb-chip-model"
                title="Model"
                disabled={disabled}
                onClick={onModelChip}
              >
                <span className="osb-ellipsis">{modelLabel}</span>
                {modelFree ? <span className="osb-chip-free">Free</span> : null}
                <LuChevronDown {...ICON_SMALL} />
              </button>
            ) : null}
            <span className="osb-chip osb-chip-client" title={clientName}>
              <StatusDot on={clientOnline} />
              <span className="osb-ellipsis">{clientName}</span>
            </span>
            <PluginSlot name="composer.toolbar" />
          </div>

          {running ? (
            <div className="osb-delivery" role="group" aria-label="While the agent is working">
              <button
                type="button"
                className={delivery === 'queue' ? 'is-on' : ''}
                aria-pressed={delivery === 'queue'}
                title="Send after the current reply finishes"
                onClick={() => onDelivery('queue')}
              >
                Queue
              </button>
              <button
                type="button"
                className={delivery === 'steer' ? 'is-on' : ''}
                aria-pressed={delivery === 'steer'}
                title="Redirect the agent right now"
                onClick={() => onDelivery('steer')}
              >
                Steer
              </button>
            </div>
          ) : null}

          <button
            type="submit"
            className={'osb-send' + (stopMode ? ' is-stop' : '')}
            title={stopMode ? 'Stop' : 'Send (Enter)'}
            aria-label={stopMode ? 'Stop' : 'Send'}
            disabled={stopMode ? disabled : !canSend}
          >
            {stopMode ? <LuSquare {...ICON_SMALL} /> : <LuArrowUp {...ICON} />}
          </button>
        </div>
      </form>
    </div>
  )
}
