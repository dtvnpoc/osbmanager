/** Files attached to a prompt. Limits match the plugin (osbplugin attachments()). */

export const MAX_FILES = 10
export const MAX_BYTES = 1400 * 1024
const MIME = /^(image\/[a-z0-9.+-]+|text\/[a-z0-9.+-]+|application\/(pdf|json))$/

export type Pending = {
  id: string
  name: string
  mime: string
  size: number
  /** base64, no data: prefix */
  data: string
  /** object URL for image thumbnails */
  preview?: string
}

/** Browsers leave the type empty for many text files. Guess from the extension. */
function guessMime(file: File) {
  if (file.type) return file.type === 'application/x-javascript' ? 'text/javascript' : file.type
  const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
  if (ext === 'json') return 'application/json'
  if (ext === 'pdf') return 'application/pdf'
  if (
    /^(txt|md|markdown|csv|tsv|log|ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|rb|php|c|h|cc|cpp|hpp|cs|swift|sh|bash|zsh|ps1|yml|yaml|toml|ini|cfg|conf|env|sql|html|htm|css|scss|xml|svg|vue|svelte|lua|dart|r|ex|exs|gradle|dockerfile|makefile)$/.test(
      ext,
    )
  )
    return ext === 'svg' ? 'image/svg+xml' : 'text/plain'
  return ''
}

function readBase64(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error ?? new Error('Could not read file'))
    reader.onload = () => {
      const url = String(reader.result ?? '')
      resolve(url.slice(url.indexOf(',') + 1))
    }
    reader.readAsDataURL(file)
  })
}

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

let counter = 0

/** Names are used as `@name` tokens in the prompt, so they must be unique and space-free. */
function uniqueName(current: Pending[], name: string) {
  if (!current.some((item) => item.name === name)) return name
  const dot = name.lastIndexOf('.')
  const base = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  for (let n = 2; ; n++) {
    const next = `${base}-${n}${ext}`
    if (!current.some((item) => item.name === next)) return next
  }
}

/**
 * Where each attachment's `@name` token sits in the final text, like OpenCode's
 * inline file mentions. Attachments whose token was deleted are left out.
 */
export function mentionOffsets(text: string, items: Pending[]) {
  const out: { item: Pending; start: number; end: number }[] = []
  const used = new Set<number>()
  for (const item of items) {
    const token = '@' + item.name
    let from = 0
    let start = -1
    while ((start = text.indexOf(token, from)) >= 0) {
      const after = text[start + token.length]
      if (!used.has(start) && (after === undefined || /\s|[.,;:!?)]/.test(after))) break
      from = start + 1
    }
    if (start < 0) continue
    used.add(start)
    out.push({ item, start, end: start + token.length })
  }
  return out
}

/**
 * Adds files to the current list. Files that break a rule are skipped, and the first
 * reason is returned as `error` so the composer can say why.
 */
export async function addFiles(
  current: Pending[],
  files: File[],
): Promise<{ next: Pending[]; error: string }> {
  const next = [...current]
  let error = ''
  let total = current.reduce((sum, item) => sum + item.size, 0)
  for (const file of files) {
    if (next.length >= MAX_FILES) {
      error ||= `Up to ${MAX_FILES} files per message.`
      break
    }
    const mime = guessMime(file)
    if (!MIME.test(mime)) {
      error ||= `${file.name}: only images, text, PDF and JSON files can be attached.`
      continue
    }
    if (total + file.size > MAX_BYTES) {
      error ||= `${file.name}: attachments are limited to ${formatBytes(MAX_BYTES)} in total.`
      continue
    }
    try {
      const data = await readBase64(file)
      total += file.size
      next.push({
        id: `att-${++counter}`,
        name: uniqueName(
          next,
          !file.name || /^image\.(png|jpe?g|gif|webp)$/i.test(file.name)
            ? `image-${next.filter((p) => p.mime.startsWith('image/')).length + 1}.${mime.split('/')[1]?.replace('jpeg', 'jpg').replace('svg+xml', 'svg') || 'png'}`
            : file.name.replace(/\s+/g, '-'),
        ),
        mime,
        size: file.size,
        data,
        preview: mime.startsWith('image/') ? URL.createObjectURL(file) : undefined,
      })
    } catch {
      error ||= `${file.name}: could not be read.`
    }
  }
  return { next, error }
}

export function releasePreviews(items: Pending[]) {
  for (const item of items) if (item.preview) URL.revokeObjectURL(item.preview)
}
