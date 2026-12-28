/*
 * One URL per page. Client pages carry the client (and session) so links can be shared and
 * reloaded; manager-wide pages do not. No path may start with a prefix the server owns:
 * /api, /ws, /oauth, /auth, /sandbox/, /health (src/main.rs serves index.html for the rest).
 *
 *   /c/:client                 sessions (home)
 *   /c/:client/s/:session      a session
 *   /c/:client/new             a new session draft
 *   /c/:client/archives | import | plugins
 *   /apps | /settings | /sandboxes | /integrations | /connect | /users
 *   /auth/device[/:code]       device sign-in page (DeviceAuth.tsx, outside the shell)
 */

export type View =
  | 'home'
  | 'session'
  | 'archives'
  | 'import'
  | 'apps'
  | 'settings'
  | 'sandboxes'
  | 'integrations'
  | 'connect'
  | 'plugins'
  | 'users'

export type Route = { view: View; clientId?: string; sessionId?: string; draft?: boolean }

const CLIENT_PAGES: Record<string, View> = {
  archives: 'archives',
  import: 'import',
  plugins: 'plugins',
}

/** Removed pages; their old links open the client's sessions. */
const RETIRED_CLIENT_PAGES = new Set(['workspace', 'opencode-api'])

const GLOBAL_PAGES: Record<string, View> = {
  apps: 'apps',
  // Before OpenCode apps replaced it; old bookmarks land there.
  devices: 'apps',
  settings: 'settings',
  sandboxes: 'sandboxes',
  integrations: 'integrations',
  connect: 'connect',
  users: 'users',
}

const slugOf = (view: View) =>
  Object.entries(CLIENT_PAGES).find(([, v]) => v === view)?.[0] ??
  Object.entries(GLOBAL_PAGES).find(([, v]) => v === view)?.[0]

function decode(part: string) {
  try {
    return decodeURIComponent(part)
  } catch {
    return ''
  }
}

/** The page a path shows, or null for a path that is no page (redirect to `/`). */
export function parseRoute(pathname: string): Route | null {
  const parts = pathname.split('/').filter(Boolean).map(decode)
  if (parts.some((p) => !p)) return null
  if (parts.length === 0) return { view: 'home' }
  if (parts.length === 1 && GLOBAL_PAGES[parts[0]]) return { view: GLOBAL_PAGES[parts[0]] }
  if (parts[0] !== 'c' || parts.length < 2) return null
  const clientId = parts[1]
  if (parts.length === 2) return { view: 'home', clientId }
  if (parts.length === 3 && parts[2] === 'new') return { view: 'session', clientId, draft: true }
  if (parts.length === 3 && CLIENT_PAGES[parts[2]]) return { view: CLIENT_PAGES[parts[2]], clientId }
  if (parts.length === 3 && RETIRED_CLIENT_PAGES.has(parts[2])) return { view: 'home', clientId }
  if (parts.length === 4 && parts[2] === 's') return { view: 'session', clientId, sessionId: parts[3] }
  return null
}

/** The path of a page. Client pages without a client fall back to `/`. */
export function routePath(view: View, clientId = '', sessionId = ''): string {
  if (GLOBAL_PAGES[slugOf(view) ?? ''] === view) return `/${slugOf(view)}`
  if (!clientId) return '/'
  const base = `/c/${encodeURIComponent(clientId)}`
  if (view === 'home') return base
  if (view === 'session') return sessionId ? `${base}/s/${encodeURIComponent(sessionId)}` : `${base}/new`
  return `${base}/${slugOf(view)}`
}
