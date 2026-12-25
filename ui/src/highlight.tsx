import type { ReactNode } from 'react'
import { common, createLowlight } from 'lowlight'
import dockerfile from 'highlight.js/lib/languages/dockerfile'
import powershell from 'highlight.js/lib/languages/powershell'
import type { Element, ElementContent, Root } from 'hast'

/*
 * Syntax highlighting for Markdown code blocks, loaded on demand. lowlight
 * returns a syntax tree that is turned into React elements here, so no HTML
 * string is ever injected.
 */

const lowlight = createLowlight({ ...common, dockerfile, powershell })

/** Longest code block that gets highlighted; longer ones stay plain. */
const MAX_LENGTH = 60_000

/** Common fence names highlight.js does not know as aliases. */
const ALIASES: Record<string, string> = {
  tsx: 'typescript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  mts: 'typescript',
  cts: 'typescript',
  jsonc: 'json',
  json5: 'json',
  zsh: 'bash',
  console: 'bash',
  shellsession: 'bash',
  ps1: 'powershell',
  pwsh: 'powershell',
  toml: 'ini',
  vue: 'xml',
  svelte: 'xml',
  html: 'xml',
  svg: 'xml',
  patch: 'diff',
  text: 'plaintext',
  txt: 'plaintext',
}

/** The highlight.js language for a fence name, or undefined when unknown. */
export function languageFor(lang: string | undefined): string | undefined {
  if (!lang) return undefined
  const name = lang.toLowerCase()
  const mapped = ALIASES[name] ?? name
  if (mapped === 'plaintext') return undefined
  return lowlight.registered(mapped) ? mapped : undefined
}

function toReact(nodes: ElementContent[], key = ''): ReactNode[] {
  return nodes.map((node, i) => {
    if (node.type === 'text') return node.value
    if (node.type !== 'element') return null
    const element = node as Element
    const names = element.properties?.className
    const className = Array.isArray(names) ? names.join(' ') : typeof names === 'string' ? names : undefined
    return (
      <span key={key + i} className={className}>
        {toReact(element.children, `${key}${i}.`)}
      </span>
    )
  })
}

/** Highlighted code as React nodes, or null when the language is unknown or the code is too long. */
export function highlightCode(code: string, lang: string | undefined): ReactNode[] | null {
  const language = languageFor(lang)
  if (!language || code.length > MAX_LENGTH) return null
  try {
    const tree: Root = lowlight.highlight(language, code)
    return toReact(tree.children as ElementContent[])
  } catch {
    return null
  }
}
