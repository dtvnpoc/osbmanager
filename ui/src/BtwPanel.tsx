import { useEffect, useRef, useState, type FormEvent } from 'react'
import { LuCopy, LuMessageCircleQuestion, LuSendHorizontal, LuTrash2, LuX } from 'react-icons/lu'
import { Markdown } from './Markdown'
import { ICON_SMALL, Spinner } from './ui'
import { formatCost } from './format'
import './btw.css'

export type BtwEntry = {
  id: number
  question: string
  status: 'loading' | 'done' | 'error'
  answer?: string
  cost?: number
  error?: string
}

/**
 * `/btw` side questions: a panel on the right (a bottom sheet on phones) with every
 * question asked in this session, newest last. Answers are one-shot and never added
 * to the conversation.
 */
export function BtwPanel({ docked = false, entries, onAsk, onClose, onClear }: {
  /** Wide screens: a block beside the chat. Otherwise a bottom sheet over it. */
  docked?: boolean
  entries: BtwEntry[]
  onAsk: (question: string) => void
  onClose: () => void
  onClear: () => void
}) {
  const [text, setText] = useState('')
  const [copied, setCopied] = useState<number | null>(null)
  const list = useRef<HTMLDivElement>(null)
  const last = entries.at(-1)

  // Follow the newest answer.
  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight, behavior: 'smooth' })
  }, [entries.length, last?.status])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  function submit(event: FormEvent) {
    event.preventDefault()
    const question = text.trim()
    if (!question) return
    onAsk(question)
    setText('')
  }

  function copy(entry: BtwEntry) {
    if (!entry.answer) return
    void navigator.clipboard?.writeText(entry.answer).then(() => {
      setCopied(entry.id)
      window.setTimeout(() => setCopied((c) => (c === entry.id ? null : c)), 1500)
    })
  }

  return (
    <>
      {docked ? null : <div className="osb-btw-backdrop" onMouseDown={onClose} />}
      <aside className={'osb-btw' + (docked ? ' is-docked' : '')} aria-label="Side questions">
        <header className="osb-btw-head">
          <LuMessageCircleQuestion {...ICON_SMALL} />
          <span className="osb-btw-title">By the way</span>
          <span className="osb-btw-sub">not added to the conversation</span>
          {entries.length > 1 ? (
            <button type="button" className="osb-pop-close" aria-label="Clear questions" title="Clear" onClick={onClear}>
              <LuTrash2 {...ICON_SMALL} />
            </button>
          ) : null}
          <button type="button" className="osb-pop-close" aria-label="Close" onClick={onClose}>
            <LuX {...ICON_SMALL} />
          </button>
        </header>
        <div className="osb-btw-list" ref={list}>
          {entries.length === 0 ? (
            <p className="osb-btw-empty">
              Ask a quick question about this session. The model sees the conversation, but the
              question and answer stay out of it.
            </p>
          ) : null}
          {entries.map((entry) => (
            <article key={entry.id} className="osb-btw-item">
              <div className="osb-btw-q">{entry.question}</div>
              {entry.status === 'loading' ? (
                <p className="osb-btw-wait"><Spinner /> Thinking…</p>
              ) : entry.status === 'error' ? (
                <p className="osb-msg-error">{entry.error}</p>
              ) : entry.answer?.trim() ? (
                <div className="osb-btw-a"><Markdown text={entry.answer} /></div>
              ) : (
                <p className="osb-btw-wait">
                  The model returned no text (it may have only used tools or reasoning). Try asking again.
                </p>
              )}
              {entry.status === 'done' ? (
                <div className="osb-btw-foot">
                  {entry.cost ? <span>{formatCost(entry.cost)}</span> : null}
                  {entry.answer?.trim() ? (
                    <button type="button" className="osb-btw-link" onClick={() => copy(entry)}>
                      <LuCopy {...ICON_SMALL} /> {copied === entry.id ? 'Copied' : 'Copy'}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </article>
          ))}
        </div>
        <form className="osb-btw-ask" onSubmit={submit}>
          <input
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder="Ask on the side…"
            aria-label="Side question"
            autoFocus
          />
          <button type="submit" className="osb-btw-send" aria-label="Ask" disabled={!text.trim()}>
            <LuSendHorizontal {...ICON_SMALL} />
          </button>
        </form>
      </aside>
    </>
  )
}
