import type { Catalog, CatalogModel, ModelRef, Project, Session } from './types'

export function atLeast(version: string | null | undefined, minimum: string) {
  if (!version) return false
  return version.localeCompare(minimum, undefined, { numeric: true }) >= 0
}

export function shortId(id: string) {
  return id.length > 8 ? id.slice(0, 8) : id
}

export function normalizePath(path: string) {
  return path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

export function inProject(directory: string | undefined, project: Project) {
  if (!directory) return false
  const dir = normalizePath(directory)
  const root = normalizePath(project.directory)
  return dir === root || dir.startsWith(root + '/')
}

export function projectFor(session: { directory?: string } | undefined, projects: Project[]) {
  if (!session) return undefined
  return projects
    .filter((project) => inProject(session.directory, project))
    .sort((a, b) => b.directory.length - a.directory.length)[0]
}

export function projectLabel(session: Session | undefined, projects: Project[]) {
  if (!session) return ''
  const project = projectFor(session, projects)
  if (project) return project.name || project.directory
  return session.directory || 'No project'
}

export function letterOf(text: string) {
  const first = text.trim().charAt(0)
  return first ? first.toUpperCase() : 'P'
}

/** 950 -> "950", 12345 -> "12.3k", 1_250_000 -> "1.3M". */
export function formatTokens(count: number) {
  if (count < 1000) return String(Math.round(count))
  if (count < 1_000_000) return (count / 1000).toFixed(1).replace(/\.0$/, '') + 'k'
  return (count / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M'
}

export function formatCost(cost: number) {
  return '$' + cost.toFixed(2)
}

/** Accepts seconds or milliseconds since the epoch. */
export function timeAgo(stamp: number, now = Date.now()) {
  const ms = stamp < 1e12 ? stamp * 1000 : stamp
  const seconds = Math.max(0, Math.round((now - ms) / 1000))
  if (seconds < 45) return 'now'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.round(hours / 24)
  if (days < 30) return `${days}d`
  return new Date(ms).toLocaleDateString()
}

export function displayModelName(name: string) {
  return name
    .replace(/\s*\[free\]/i, '')
    .replace(/\s+free$/i, '')
    .trim()
}

/** Free when the id or name says so. Anything unclear is treated as not free. */
export function isFreeModel(model: { id: string; name?: string }) {
  return /free/i.test(model.id) || /free/i.test(model.name ?? '')
}

/**
 * Models grouped by provider: providers in the order they first appear, each
 * provider's models together in their original order. The catalog can
 * interleave providers, which would otherwise split one provider into chunks.
 */
export function groupByProvider<T extends { providerID: string }>(models: T[]): T[] {
  const groups = new Map<string, T[]>()
  for (const model of models) {
    const group = groups.get(model.providerID)
    if (group) group.push(model)
    else groups.set(model.providerID, [model])
  }
  return [...groups.values()].flat()
}

export function findModel(catalog: Catalog | null, ref: ModelRef | null | undefined) {
  if (!catalog || !ref) return undefined
  return catalog.models.find(
    (model: CatalogModel) => model.providerID === ref.providerID && model.id === ref.id,
  )
}

/** `high` → `High`, `xhigh` → `XHigh`, like OpenCode Desktop's variant names. */
export function variantLabel(variant: string) {
  if (/^x+high$/i.test(variant)) return variant.slice(0, -4).toUpperCase() + 'High'
  return variant.charAt(0).toUpperCase() + variant.slice(1)
}

const RECENT_MODELS = 'osb.recentModels'

/** Models picked last on a client, newest first (this browser only). */
export function recentModelList(clientId: string): ModelRef[] {
  try {
    const all = JSON.parse(localStorage.getItem(RECENT_MODELS) || '{}') as Record<string, ModelRef[]>
    const list = all[clientId]
    return Array.isArray(list)
      ? list.filter((m) => m && typeof m.providerID === 'string' && typeof m.id === 'string')
      : []
  } catch {
    return []
  }
}

export function rememberModelFor(clientId: string, ref: ModelRef) {
  if (!clientId) return
  try {
    const all = JSON.parse(localStorage.getItem(RECENT_MODELS) || '{}') as Record<string, ModelRef[]>
    const rest = recentModelList(clientId).filter((m) => m.providerID !== ref.providerID || m.id !== ref.id)
    all[clientId] = [{ providerID: ref.providerID, id: ref.id, ...(ref.variant ? { variant: ref.variant } : {}) }, ...rest].slice(0, 8)
    localStorage.setItem(RECENT_MODELS, JSON.stringify(all))
  } catch {
    // Storage full or blocked: recents are a convenience.
  }
}

export function isTouchDevice() {
  return typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches
}

/** Readable text for the sync error codes clients report. */
export function syncErrorText(error: string) {
  return error === 'upgrade_required'
    ? 'Plugin too old for synced opencode.json. Rerun the install command, then restart OpenCode.'
    : error
}
