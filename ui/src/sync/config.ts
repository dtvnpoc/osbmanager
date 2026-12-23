import { parse, type ParseError } from 'jsonc-parser'

export const CONFIG_PATH = 'opencode.json'
export const canonicalPath = (path: string) => (path === 'opencode.jsonc' ? CONFIG_PATH : path)

export function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function strictObject(text: string): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    /* Report a useful editor error below. */
  }
  if (!isObject(value))
    throw Error('Expected a valid JSON object. Remove comments and trailing commas before saving.')
  return value
}

// Only used for imported OpenCode config. Other JSONC files are opaque.
export function canonicalConfig(text: string) {
  const errors: ParseError[] = []
  const value: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length || !isObject(value))
    throw Error('Invalid OpenCode config. Correct the syntax on the source machine first.')
  return JSON.stringify(value, null, 2) + '\n'
}
