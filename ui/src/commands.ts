import type { Catalog } from './types'

/**
 * global  – handled by the shell (works without an open session)
 * session – handled by the session page
 * server  – forwarded to the plugin through sessions.command
 */
export type CommandScope = 'global' | 'session' | 'server' | 'plugin'
export type CommandArg = 'none' | 'optional' | 'required'

export type SlashCommand = {
  name: string
  description: string
  scope: CommandScope
  arg: CommandArg
  hint?: string
  shortcut?: string
  needsSession: boolean
  /** Set for GUI plugin commands: which plugin owns it and which command id to run. */
  plugin?: { pluginId: string; pluginName: string; commandId: string }
}

/** A command a GUI plugin registered with a slash name. */
export type PluginSlashCommand = {
  pluginId: string
  pluginName: string
  id: string
  title: string
  description?: string
  slash?: string
  slashArguments?: boolean
}

const SERVER_HINTS: Record<string, string> = {
  review: '[commit|branch|pr]',
  goal: '<objective>',
}

const SERVER_DESCRIPTIONS: Record<string, string> = {
  init: 'Guided AGENTS.md setup',
  review: 'Review changes [commit|branch|pr]',
  goal: 'Keep working until an objective is met',
  automation: 'Create or manage automations',
}

/** Order follows OpenCode. `/terminal` is left out because there is no PTY over the bridge. */
const BUILTIN: SlashCommand[] = [
  {
    name: 'new',
    description: 'Start a new session',
    scope: 'global',
    arg: 'optional',
    hint: '[title]',
    needsSession: false,
  },
  {
    name: 'compact',
    description: 'Summarize the session to reduce context size',
    scope: 'session',
    arg: 'none',
    needsSession: true,
  },
  {
    name: 'export',
    description: 'Export the full session transcript as JSON',
    scope: 'session',
    arg: 'none',
    needsSession: true,
  },
  {
    name: 'cd',
    description: 'Move the session to another directory',
    scope: 'session',
    arg: 'required',
    hint: '<directory>',
    needsSession: true,
  },
  {
    name: 'open',
    description: 'Search sessions and commands',
    scope: 'global',
    arg: 'none',
    shortcut: 'Ctrl+P',
    needsSession: false,
  },
  {
    name: 'mcp',
    description: 'Show MCP server status',
    scope: 'session',
    arg: 'none',
    needsSession: true,
  },
  {
    name: 'model',
    description: 'Select a different model',
    scope: 'session',
    arg: 'none',
    needsSession: true,
  },
  {
    name: 'connect',
    description: 'Connect a model provider',
    scope: 'global',
    arg: 'none',
    needsSession: false,
  },
  {
    name: 'reload',
    description: 'Reload agents, commands, skills, MCP servers and plugins',
    scope: 'global',
    arg: 'none',
    needsSession: false,
  },
  {
    name: 'agent',
    description: 'Select a different agent',
    scope: 'session',
    arg: 'none',
    shortcut: 'Ctrl+.',
    needsSession: true,
  },
  {
    name: 'goal',
    description: 'Set a goal the agent keeps working toward until it is met',
    scope: 'session',
    arg: 'optional',
    hint: '[goal]',
    needsSession: true,
  },
  {
    name: 'btw',
    description: 'Get a one-shot answer without adding to the conversation',
    scope: 'session',
    arg: 'required',
    hint: '<question>',
    needsSession: true,
  },
  {
    name: 'feedback',
    description: 'Send feedback',
    scope: 'global',
    arg: 'none',
    needsSession: false,
  },
  {
    name: 'rename',
    description: 'Rename the session, or generate a new title when run without one',
    scope: 'session',
    arg: 'optional',
    hint: '[title]',
    needsSession: true,
  },
  {
    name: 'usage',
    description: 'Show token and cost usage for this session',
    scope: 'session',
    arg: 'none',
    needsSession: true,
  },
]

/** Server commands first (init, review, goal…), then the built-ins. Built-ins win name clashes. */
export function buildCommands(
  catalogCommands: Catalog['commands'] | undefined,
  pluginCommands: PluginSlashCommand[] = [],
  supportsGoal = false,
): SlashCommand[] {
  const builtins = supportsGoal ? BUILTIN : BUILTIN.filter((command) => command.name !== 'goal')
  const taken = new Set(builtins.map((command) => command.name))
  const server: SlashCommand[] = []
  const fromPlugins: SlashCommand[] = []

  for (const entry of catalogCommands ?? []) {
    if (taken.has(entry.name)) continue
    taken.add(entry.name)
    server.push({
      name: entry.name,
      description: entry.description || SERVER_DESCRIPTIONS[entry.name] || 'Custom command',
      scope: 'server',
      arg: 'optional',
      hint: SERVER_HINTS[entry.name],
      needsSession: true,
    })
  }

  // Plugin commands that only have a title (no slash name) are reachable from the palette.
  for (const entry of pluginCommands) {
    const name = entry.slash ?? ''
    if (!name || taken.has(name)) continue
    taken.add(name)
    fromPlugins.push({
      name,
      description: `${entry.pluginName}: ${entry.description || entry.title}`,
      scope: 'plugin',
      arg: entry.slashArguments ? 'optional' : 'none',
      hint: entry.slashArguments ? '[text]' : undefined,
      needsSession: false,
      plugin: { pluginId: entry.pluginId, pluginName: entry.pluginName, commandId: entry.id },
    })
  }

  return [...server, ...fromPlugins, ...builtins]
}

export function filterCommands(commands: SlashCommand[], query: string): SlashCommand[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return commands

  const starts = commands.filter((command) => command.name.startsWith(needle))
  const rest = commands.filter(
    (command) =>
      !command.name.startsWith(needle) &&
      (command.name.includes(needle) || command.description.toLowerCase().includes(needle)),
  )
  return [...starts, ...rest]
}

/** "/cd  C:\work" -> { name: 'cd', arg: 'C:\work' }. Returns null when the text is not a command. */
export function parseSlash(line: string): { name: string; arg: string } | null {
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(line.trim())
  if (!match) return null
  return { name: match[1], arg: (match[2] ?? '').trim() }
}
