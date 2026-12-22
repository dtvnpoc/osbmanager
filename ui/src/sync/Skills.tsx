import { useState } from 'react'
import { Block, Btn, ConfirmButton, Empty, Notice } from '../ui'
import type { Controls } from './SettingsPage'

type Candidate = {
  id: string
  name: string | null
  description: string | null
  path: string
  files: number
  size: number
  installed: boolean
  update: boolean
  error: string | null
}
type Resolution = {
  resolve_id: string
  repo: string
  ref: string
  commit: string
  skills: Candidate[]
}
type Update = { id: string; latest: string | null; error: string | null; update: boolean }

// Accept the familiar CLI notation as data, never as a shell command.
function parseSource(input: string, names: string) {
  const words = input
    .trim()
    .replace(/^npx\s+skills\s+add\s+/, '')
    .split(/\s+/)
    .map((w) => w.replace(/^['"]|['"]$/g, ''))
  const source = words.shift()
  if (!source) throw Error('Enter a GitHub source.')
  const picked = names.split(/[\s,]+/).filter(Boolean)
  while (words.length) {
    const flag = words.shift(),
      value = words.shift()
    if (!value || !['--skill', '-s'].includes(flag!))
      throw Error('Use --skill name after the repository URL.')
    picked.push(value)
  }
  return { source, picked: picked.map((s) => s.toLowerCase()) }
}

export function Skills({ state, api, run, commit }: Controls) {
  const [source, setSource] = useState(''),
    [names, setNames] = useState(''),
    [ref, setRef] = useState('')
  const [result, setResult] = useState<Resolution>(),
    [ids, setIds] = useState<string[]>([])
  const [updates, setUpdates] = useState<Update[]>()
  const [notice, setNotice] = useState('')
  async function resolve(input: string, selected: string, branch: string) {
    const { source, picked } = parseSource(input, selected)
    const r = await api<Resolution>('/api/sync/skills/resolve', 'POST', {
      source,
      ref: branch.trim() || undefined,
    })
    const chosen = r.skills.filter(
      (s) =>
        !s.error &&
        (!s.installed || s.update) &&
        (picked.includes('*') ||
          picked.includes(s.id.toLowerCase()) ||
          picked.includes(s.name?.toLowerCase() ?? '')),
    )
    setIds(chosen.map((s) => s.id))
    setResult(r)
    setNotice(
      picked.length && !chosen.length
        ? 'No new or updated skills matched that name. Select a skill below.'
        : '',
    )
  }
  const plain = state.files.filter((f) => f.path.startsWith('skills/') && f.path.endsWith('.md'))
  return (
    <>
      <Block
        title="Add skills"
        hint="Paste a GitHub source or a skills add command. Clients install the pinned files, not the command."
      >
        <input
          aria-label="Skill source"
          placeholder="https://github.com/mattpocock/skills"
          value={source}
          onChange={(e) => {
            setSource(e.target.value)
            setResult(undefined)
          }}
        />
        <form
          onSubmit={(e) => {
            e.preventDefault()
            run(() => resolve(source, names, ref))
          }}
        >
          <input
            aria-label="Skill names"
            placeholder="improve-codebase-architecture"
            value={names}
            onChange={(e) => setNames(e.target.value)}
          />
          <input
            aria-label="Branch or tag"
            placeholder="Branch or tag (optional)"
            value={ref}
            onChange={(e) => setRef(e.target.value)}
          />
          <Btn type="submit" variant="outline" disabled={!source.trim()}>
            Find skills
          </Btn>
        </form>
        {result && (
          <>
            <div className="row">
              <strong>
                {result.repo} · {result.commit.slice(0, 10)}
              </strong>
              <Btn onClick={() => setResult(undefined)}>Cancel</Btn>
            </div>
            {notice && <Notice tone="info">{notice}</Notice>}
            <div className="candidates">
              {result.skills.length === 0 && <Empty>No SKILL.md files found.</Empty>}
              {[...result.skills]
                .sort((a, b) => Number(ids.includes(b.id)) - Number(ids.includes(a.id)))
                .map((s) => (
                  <label key={s.path}>
                    <input
                      type="checkbox"
                      checked={ids.includes(s.id)}
                      disabled={!!s.error || (s.installed && !s.update)}
                      onChange={(e) =>
                        setIds(e.target.checked ? [...ids, s.id] : ids.filter((id) => id !== s.id))
                      }
                    />
                    <span>
                      <strong>{s.id}</strong> ·{' '}
                      {s.error ||
                        (s.installed
                          ? s.update
                            ? 'Update available'
                            : 'Installed'
                          : `${s.files} files`)}
                      <small>{s.description || s.path}</small>
                    </span>
                  </label>
                ))}
            </div>
            <p className="osb-hint">
              Only install skills you trust. Instructions and supporting scripts will be available
              to every syncing machine, including future connections.
            </p>
            <Btn
              variant="primary"
              disabled={!ids.length}
              onClick={() =>
                run(() =>
                  commit(
                    `Install ${ids.length === 1 ? ids[0] : `${ids.length} skills`} from ${result.repo}`,
                    {
                      skills: { upsert: ids.map((id) => ({ id, resolve_id: result.resolve_id })) },
                    },
                  ),
                )
              }
            >
              Install & push ({ids.length})
            </Btn>
          </>
        )}
      </Block>
      <Block
        title="Installed skills"
        hint="OpenCode discovers these globally. A skill may require an explicit @mention."
      >
        {state.skills.length ? (
          <Btn
            variant="outline"
            onClick={() =>
              run(async () => setUpdates(await api<Update[]>('/api/sync/skills/check', 'POST')))
            }
          >
            Check for updates
          </Btn>
        ) : (
          <Empty>No GitHub skills installed.</Empty>
        )}
        {state.skills.map((s) => {
          const u = updates?.find((v) => v.id === s.id)
          return (
            <div className="entry" key={s.id}>
              <strong>{s.id}</strong>
              <small>{s.description}</small>
              <div className="row">
                <span>
                  {s.repo} · {s.ref} · {s.commit.slice(0, 10)} · {s.files.length} files
                </span>
                {u?.update ? (
                  <Btn onClick={() => run(() => resolve(s.repo, s.id, s.ref))}>Review update</Btn>
                ) : (
                  u && <small>{u.error || 'Up to date'}</small>
                )}
                <ConfirmButton
                  label="Remove"
                  confirmLabel="Remove & push"
                  onConfirm={() =>
                    run(() => commit(`Remove skill ${s.id}`, { skills: { remove: [s.id] } }))
                  }
                />
              </div>
            </div>
          )
        })}
        {plain.length > 0 && (
          <>
            <strong>From synced files</strong>
            {plain.map((f) => (
              <small key={f.path}>{f.path}</small>
            ))}
          </>
        )}
      </Block>
    </>
  )
}
