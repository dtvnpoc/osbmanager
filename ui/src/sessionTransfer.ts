/**
 * Moving a session to another client with OpenCode's own transfer API:
 * export it (and its child sessions) on the source, import it on the target at the
 * chosen folder, and only then delete the original. A failed import removes what
 * was already imported on the target, so a session is never lost or duplicated.
 *
 * With plugin 0.2.120+ on both clients each session goes over as a whole export
 * in pieces (`transferChunks`), so there is no size limit. Older plugins relay at
 * most 1.5 MiB per session.
 */
import { copySession, type ImportResult } from './transferChunks'

type Rpc = <T>(clientId: string, method: string, params?: Record<string, unknown>) => Promise<T>
type ApiResult = { status: number; data?: any; truncated?: boolean }
type Transcript = {
  info: { id: string; parentID?: string; [key: string]: unknown }
  messages: unknown[]
}

/** The plugin relays at most 1.5 MiB per response and the socket 2 MiB per message. */
const MAX_IMPORT_BYTES = 1900 * 1024
/** Safety limit on a session tree moved in one go (subagent-heavy sessions reach hundreds). */
const MAX_SESSIONS = 2000
/** Sessions exported or imported at the same time. */
const PARALLEL = 4

/** Runs `work` over `items`, at most `PARALLEL` at a time, keeping the order of results. */
async function inParallel<T, R>(
  items: T[],
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const lanes = Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await work(items[index], index)
    }
  })
  await Promise.all(lanes)
  return results
}

export type TransferProgress = {
  step: 'list' | 'export' | 'import' | 'delete'
  done: number
  total: number
}

const call = (rpc: Rpc, clientId: string, request: Record<string, unknown>) =>
  rpc<ApiResult>(clientId, 'api.request', request)

async function exportOne(rpc: Rpc, clientId: string, sessionID: string): Promise<Transcript> {
  const result = await call(rpc, clientId, {
    method: 'GET',
    path: `/api/experimental/session/${encodeURIComponent(sessionID)}/export`,
  })
  if (result.truncated) {
    throw new Error(
      'This session is over 1.5 MiB. Update OSB on both computers (plugin 0.2.120 or later) to move it.',
    )
  }
  if (result.status === 404) throw new Error('The session no longer exists on the source client.')
  const data = result.data?.data
  if (
    result.status !== 200 ||
    typeof data?.info?.id !== 'string' ||
    !Array.isArray(data.messages)
  ) {
    throw new Error(`The source client could not export the session (HTTP ${result.status}).`)
  }
  return data as Transcript
}

/** Every descendant of `rootID` with its parent, parents before children. */
async function descendants(
  rpc: Rpc,
  clientId: string,
  rootID: string,
): Promise<{ id: string; parentID: string }[]> {
  const found: { id: string; parentID: string }[] = []
  const queue = [rootID]
  const seen = new Set<string>([rootID])
  while (queue.length) {
    const parentID = queue.shift()!
    // A parent may have more children than one page: follow the cursor.
    let cursor: string | undefined
    for (let page = 0; page < 100; page++) {
      const result = await call(rpc, clientId, {
        method: 'GET',
        path: '/api/session',
        query: { parentID, limit: 100, ...(cursor ? { cursor } : {}) },
      })
      if (result.status !== 200 || !Array.isArray(result.data?.data)) {
        throw new Error(`The source client could not list child sessions (HTTP ${result.status}).`)
      }
      for (const child of result.data.data as { id?: unknown }[]) {
        if (typeof child.id !== 'string' || seen.has(child.id)) continue
        seen.add(child.id)
        found.push({ id: child.id, parentID })
        queue.push(child.id)
        if (found.length + 1 > MAX_SESSIONS) {
          throw new Error(
            `This session has more than ${MAX_SESSIONS - 1} child sessions; move it with Export and Import.`,
          )
        }
      }
      const next = result.data?.cursor?.next
      if (typeof next !== 'string' || !next || next === cursor || result.data.data.length === 0)
        break
      cursor = next
    }
  }
  return found
}

/** The imported session's id, or a clear error for OpenCode's import answer. */
export function importedID(result: ImportResult): string {
  if (result.status === 409) {
    throw new Error(
      'The target client already has this session (or some of its messages). Nothing was changed there.',
    )
  }
  if (result.status === 400)
    throw new Error('The target client rejected the session. Its OpenCode may be too old.')
  if (result.status === 404)
    throw new Error('The target client could not find the import endpoint or a parent session.')
  const id = result.data?.data?.id
  if (result.status !== 200 || typeof id !== 'string') {
    throw new Error(`The target client did not confirm the import (HTTP ${result.status}).`)
  }
  return id
}

async function importOne(
  rpc: Rpc,
  clientId: string,
  transcript: Transcript,
  directory: string,
): Promise<string> {
  const body = { info: transcript.info, messages: transcript.messages, location: { directory } }
  if (new Blob([JSON.stringify(body)]).size > MAX_IMPORT_BYTES) {
    throw new Error(
      'This session is over 1.5 MiB. Update OSB on both computers (plugin 0.2.120 or later) to move it.',
    )
  }
  return importedID(
    await call(rpc, clientId, { method: 'POST', path: '/api/experimental/session/import', body }),
  )
}

const remove = (rpc: Rpc, clientId: string, sessionID: string) =>
  call(rpc, clientId, { method: 'DELETE', path: `/api/session/${encodeURIComponent(sessionID)}` })

export async function transferSession(
  rpc: Rpc,
  from: string,
  sessionID: string,
  to: string,
  directory: string,
  onProgress?: (progress: TransferProgress) => void,
  chunked = false,
): Promise<string> {
  if (from === to) throw new Error('Pick a different client, or use Move to project.')
  if (!directory) throw new Error('Pick a folder on the target client.')

  onProgress?.({ step: 'list', done: 0, total: 1 })
  const tree = [{ id: sessionID, parentID: '' }, ...(await descendants(rpc, from, sessionID))]
  if (chunked) return moveChunked(rpc, from, to, directory, tree, onProgress)
  const ids = tree.map((node) => node.id)
  let exported = 0
  const transcripts = await inParallel(ids, async (id) => {
    const transcript = await exportOne(rpc, from, id)
    onProgress?.({ step: 'export', done: ++exported, total: ids.length })
    return transcript
  })

  let rootID = ''
  try {
    // The root first, then children level by level (a child needs its parent
    // on the target), each level a few at a time.
    const level = new Map<string, number>([[sessionID, 0]])
    for (const t of transcripts) {
      if (t.info.id === sessionID) continue
      level.set(t.info.id, (level.get(t.info.parentID ?? '') ?? 0) + 1)
    }
    const depth = Math.max(...level.values())
    let imported = 0
    for (let d = 0; d <= depth; d++) {
      const batch = transcripts.filter((t) => (level.get(t.info.id) ?? 1) === d)
      await inParallel(batch, async (transcript) => {
        const id = await importOne(rpc, to, transcript, directory)
        if (transcript.info.id === sessionID) rootID = id
        onProgress?.({ step: 'import', done: ++imported, total: transcripts.length })
      })
    }
  } catch (caught) {
    // Deleting the imported root also deletes the children imported under it.
    if (rootID) await remove(rpc, to, rootID).catch(() => undefined)
    throw caught
  }

  await removeOriginal(rpc, from, sessionID)
  return rootID
}

async function removeOriginal(rpc: Rpc, from: string, sessionID: string) {
  const deleted = await remove(rpc, from, sessionID).catch(() => null)
  if (!deleted || (deleted.status !== 204 && deleted.status !== 200 && deleted.status !== 404)) {
    throw new Error(
      'The session was copied to the other client, but the original could not be deleted. Delete it by hand.',
    )
  }
}

/** Export → import of each session in the tree, in pieces: parents first, a few at a time. */
async function moveChunked(
  rpc: Rpc,
  from: string,
  to: string,
  directory: string,
  tree: { id: string; parentID: string }[],
  onProgress?: (progress: TransferProgress) => void,
): Promise<string> {
  const rootID = tree[0].id
  const level = new Map<string, number>([[rootID, 0]])
  for (const node of tree.slice(1)) level.set(node.id, (level.get(node.parentID) ?? 0) + 1)
  const depth = Math.max(...level.values())
  let importedRoot = ''
  let done = 0
  onProgress?.({ step: 'import', done, total: tree.length })
  try {
    for (let d = 0; d <= depth; d++) {
      const batch = tree.filter((node) => level.get(node.id) === d)
      await inParallel(batch, async (node) => {
        const id = importedID(await copySession(rpc, from, node.id, to, directory))
        if (node.id === rootID) importedRoot = id
        onProgress?.({ step: 'import', done: ++done, total: tree.length })
      })
    }
  } catch (caught) {
    // Deleting the imported root also deletes the children imported under it.
    if (importedRoot) await remove(rpc, to, importedRoot).catch(() => undefined)
    throw caught
  }
  onProgress?.({ step: 'delete', done: 0, total: 1 })
  await removeOriginal(rpc, from, rootID)
  return importedRoot
}
