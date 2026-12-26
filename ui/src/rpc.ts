import { HttpError } from './api'
import { live } from './live'

/** Wall-clock budget for the slow RPCs (/btw, /rename without a title, /compact, commands). */
export const LONG_RPC_MS = 125_000

/**
 * Same wire format as `api.request` for `POST /api/clients/{id}/rpc`, but with a long timeout.
 * `api.request` gives up after 35 s, which is too short for model-backed calls.
 */
export async function longRpc<T>(
  token: string,
  clientId: string,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = LONG_RPC_MS,
): Promise<T> {
  const viaSocket = live.rpc<T>(clientId, method, params, timeoutMs)
  if (viaSocket) return viaSocket
  const response = await fetch(`/api/clients/${encodeURIComponent(clientId)}/rpc`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  })

  if (!response.ok) {
    const data = (await response.json().catch(() => null)) as { error?: string } | null
    throw new HttpError(data?.error ?? `Request failed (${response.status})`, response.status)
  }

  const data = (await response.json()) as { result: T }
  return data.result
}
