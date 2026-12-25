/**
 * Shell tool calls that OpenCode moved to the background (timeout or "Move tools to background").
 * The tool part ends "completed" while the command keeps running as a job with a shell ID.
 */

const SHELL_TOOL = /^(shell|bash)$/i
const MOVED = /Command moved to the background \(shell ID: (sh_[A-Za-z0-9]+)\)/

export function isShellTool(name: string | undefined): boolean {
  return !!name && SHELL_TOOL.test(name)
}

/** Shell ID from the persisted output text (messages carry no tool metadata). */
export function backgroundFromOutput(name: string | undefined, output: string | undefined): string | undefined {
  if (!isShellTool(name) || !output) return undefined
  return MOVED.exec(output)?.[1]
}

/** Shell ID from a live `session.tool.success` event (`data.metadata`). */
export function backgroundFromMetadata(name: string | undefined, metadata: unknown): string | undefined {
  if (!isShellTool(name) || !metadata || typeof metadata !== 'object') return undefined
  const meta = metadata as { status?: unknown; shellID?: unknown }
  return meta.status === 'running' && typeof meta.shellID === 'string' && /^sh_[A-Za-z0-9]+$/.test(meta.shellID)
    ? meta.shellID
    : undefined
}

/**
 * The output without OpenCode's model-facing notes: the "Output is streaming to: <path>"
 * line and the "You will be notified…" paragraph.
 */
export function stripBackgroundNotes(output: string): string {
  return output
    .split(/\n{2,}/)
    .filter((block) => !/^\s*You will be notified/i.test(block))
    .map((block) =>
      block
        .split('\n')
        .filter((line) => !/^\s*Output is streaming to:/i.test(line))
        .join('\n'),
    )
    .filter((block) => block.trim())
    .join('\n\n')
    .trim()
}
