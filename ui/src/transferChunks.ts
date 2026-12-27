/**
 * Whole OpenCode session exports in pieces (plugin 0.2.120+). A piece is at most
 * 768 KiB, so a session of any size fits through the client socket: it can be
 * downloaded, uploaded, or moved between computers as an export and an import.
 */
import { atLeast } from './format'

type Rpc = <T>(clientId: string, method: string, params?: Record<string, unknown>) => Promise<T>
export type ImportResult = { status: number; data?: any }
export type Progress = (done: number, total: number) => void

export const CHUNKED_VERSION = '0.2.120'
export const canChunk = (version: string | null | undefined) => atLeast(version, CHUNKED_VERSION)
/** Matches the plugin's piece size. */
const PIECE = 768 * 1024

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** Exports a session on `clientId` and reads it piece by piece. */
async function* exportPieces(rpc: Rpc, clientId: string, sessionID: string, onProgress?: Progress) {
  const started = await rpc<{ transferID: string; size: number }>(clientId, 'transfer.export', {
    sessionID,
  })
  onProgress?.(0, started.size)
  for (let offset = 0, done = false; !done; ) {
    const piece = await rpc<{ data: string; done: boolean }>(clientId, 'transfer.read', {
      transferID: started.transferID,
      offset,
    })
    const bytes = fromBase64(piece.data)
    offset += bytes.length
    done = piece.done || !bytes.length
    onProgress?.(offset, started.size)
    yield bytes
  }
}

/** Uploads pieces to `clientId` and imports them into `directory`. */
async function importPieces(
  rpc: Rpc,
  clientId: string,
  pieces: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  directory: string,
): Promise<ImportResult> {
  let transferID: string | undefined
  let offset = 0
  for await (const bytes of pieces) {
    for (let at = 0; at < bytes.length; at += PIECE) {
      const part = bytes.subarray(at, at + PIECE)
      const result = await rpc<{ transferID: string }>(clientId, 'transfer.write', {
        ...(transferID ? { transferID } : {}),
        offset,
        data: toBase64(part),
      })
      transferID = result.transferID
      offset += part.length
    }
  }
  if (!transferID) throw new Error('The export is empty.')
  return rpc<ImportResult>(clientId, 'transfer.import', { transferID, directory })
}

/** A session's OpenCode export as a file, any size. */
export async function exportFile(
  rpc: Rpc,
  clientId: string,
  sessionID: string,
  onProgress?: Progress,
): Promise<Blob> {
  const parts: Uint8Array<ArrayBuffer>[] = []
  for await (const bytes of exportPieces(rpc, clientId, sessionID, onProgress)) parts.push(bytes)
  return new Blob(parts, { type: 'application/json' })
}

/** Imports an export file into `directory` on `clientId`, any size. */
export async function importFile(
  rpc: Rpc,
  clientId: string,
  file: Blob,
  directory: string,
  onProgress?: Progress,
): Promise<ImportResult> {
  async function* read() {
    for (let at = 0; at < file.size; at += PIECE) {
      yield new Uint8Array(await file.slice(at, at + PIECE).arrayBuffer())
      onProgress?.(Math.min(at + PIECE, file.size), file.size)
    }
  }
  onProgress?.(0, file.size)
  return importPieces(rpc, clientId, read(), directory)
}

/** Exports a session on `from` and imports it on `to`, without holding it whole in the browser. */
export function copySession(
  rpc: Rpc,
  from: string,
  sessionID: string,
  to: string,
  directory: string,
): Promise<ImportResult> {
  return importPieces(rpc, to, exportPieces(rpc, from, sessionID), directory)
}

/** Saves a blob as a file in the browser. */
export function saveFile(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
