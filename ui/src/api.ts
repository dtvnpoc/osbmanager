export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export async function request<T>(
  token: string,
  path: string,
  method: Method = 'GET',
  body?: unknown,
): Promise<T> {
  const headers: Record<string, string> = {}

  if (token) {
    headers.Authorization = `Bearer ${token}`
  }

  const raw = body instanceof Blob
  if (body !== undefined && !raw) {
    headers['Content-Type'] = 'application/json'
  }

  const response = await fetch(path, {
    method,
    headers,
    body: raw ? body : body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(path.startsWith('/api/sync/') ? 150_000 : 35_000),
  })

  if (!response.ok) {
    const data = (await response.json().catch(() => null)) as { error?: string } | null
    throw new HttpError(data?.error ?? `Request failed (${response.status})`, response.status)
  }

  if (response.status === 204) {
    return undefined as T
  }

  if (method === 'GET' && path.startsWith('/api/sync/blobs/')) return (await response.blob()) as T
  return (await response.json()) as T
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Request failed'
}

/** Errors that only mean "the client (or the manager link) is away right now". */
export function isConnectionError(message: string): boolean {
  return /client (offline|disconnected)|is offline|tunnel (unavailable|closed)|did not answer|timed out|failed to fetch|networkerror|load failed|live connection/i.test(
    message,
  )
}
