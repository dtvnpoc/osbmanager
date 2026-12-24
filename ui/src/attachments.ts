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
        name: file.name || (mime.startsWith('image/') ? 'pasted-image.png' : 'file'),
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
