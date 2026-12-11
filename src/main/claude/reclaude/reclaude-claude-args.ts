import { extractAgentLaunchCommand } from '../../../shared/agent-launch/startup/agent-command-line-intent'
import { extractLeadingEnvAssignments } from '../../../shared/shell/launch/command-environment'

const RECLAUDE_CLAUDE_BIN_RE = /^rec(?:laude)?(?:\.(?:exe|cmd|bat))?$/i

function basenameCrossPlatform(rawPath: string | undefined | null): string {
  const trimmed = String(rawPath ?? '')
    .trim()
    .replace(/^["']+|["']+$/g, '')
  if (!trimmed) {
    return ''
  }
  const slashIndex = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return slashIndex >= 0 ? trimmed.slice(slashIndex + 1) : trimmed
}

export function isReclaudeClaudeBinary(programOrPath: string | undefined | null): boolean {
  if (process.env.ORCA_RECLAUDE === '0') {
    return false
  }
  const base = basenameCrossPlatform(programOrPath)
  return base.length > 0 && RECLAUDE_CLAUDE_BIN_RE.test(base)
}

function scanCommandTokens(raw: string, platform: NodeJS.Platform = process.platform): string[] {
  const tokens: string[] = []
  let i = 0
  while (i < raw.length) {
    while (i < raw.length && /\s/.test(raw[i]!)) {
      i += 1
    }
    if (i >= raw.length) {
      break
    }
    let value = ''
    let quote: '"' | "'" | null = null
    while (i < raw.length) {
      const ch = raw[i]!
      if (quote === "'") {
        // Single quotes are strictly literal across POSIX and PowerShell.
        if (ch === "'") {
          quote = null
        } else {
          value += ch
        }
        i += 1
        continue
      }
      if (quote === '"') {
        // Keep backslashes literal on Windows so UNC/quoted paths (e.g. \\server\share\rec.exe) survive.
        if (
          ch === '\\' &&
          i + 1 < raw.length &&
          (raw[i + 1] === '"' || (platform !== 'win32' && raw[i + 1] === '\\'))
        ) {
          value += raw[i + 1]!
          i += 2
        } else if (ch === '"') {
          quote = null
          i += 1
        } else {
          value += ch
          i += 1
        }
        continue
      }
      if (/\s/.test(ch)) {
        break
      }
      if (ch === '"' || ch === "'") {
        quote = ch
        i += 1
      } else if (
        platform !== 'win32' &&
        ch === '\\' &&
        i + 1 < raw.length &&
        /\s|["']/.test(raw[i + 1]!)
      ) {
        value += raw[i + 1]!
        i += 2
      } else {
        value += ch
        i += 1
      }
    }
    if (value.length > 0) {
      tokens.push(value)
    }
  }
  return tokens
}

/** Split compound shell command lines on unquoted `&&`, `||`, `;`, or newlines. */
function splitShellSegments(raw: string): string[] {
  const segments: string[] = []
  let start = 0
  let quote: '"' | "'" | null = null
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!
    if (quote === "'") {
      if (ch === "'") {
        quote = null
      }
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < raw.length && raw[i + 1] === '"') {
        i += 1
      } else if (ch === '"') {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      segments.push(raw.slice(start, i))
      start = i + 1
      continue
    }
    if ((ch === '&' && raw[i + 1] === '&') || (ch === '|' && raw[i + 1] === '|')) {
      segments.push(raw.slice(start, i))
      i += 1
      start = i + 1
    }
  }
  segments.push(raw.slice(start))
  return segments
}

export type ReclaudeClaudeArgsSplit = {
  orgId?: string
  orgArgs: string[]
  prefixArgs: string[]
  remainingArgs: string[]
}

/** Reclaude requires `[--org <id>] cli` before Claude Code flags. */
export function splitReclaudeClaudeArgs(args: readonly string[]): ReclaudeClaudeArgsSplit {
  const remainingArgs: string[] = []
  let orgId: string | undefined
  let pastDoubleDash = false
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!
    if (!pastDoubleDash) {
      if (token === '--') {
        pastDoubleDash = true
        remainingArgs.push(token)
        continue
      }
      if (remainingArgs.length === 0 && token === 'cli') {
        continue
      }
      if (token === '--org') {
        const next = args[index + 1]
        if (next && next.trim().length > 0 && !next.startsWith('-')) {
          orgId = next.trim()
          index += 1
          continue
        }
      }
      if (token.startsWith('--org=')) {
        const extracted = token.slice('--org='.length).trim()
        if (extracted.length > 0) {
          orgId = extracted
          continue
        }
      }
    }
    remainingArgs.push(token)
  }
  const orgArgs = orgId ? ['--org', orgId] : []
  return {
    ...(orgId ? { orgId } : {}),
    orgArgs,
    prefixArgs: [...orgArgs, 'cli'],
    remainingArgs
  }
}

export function rewriteReclaudeClaudePrefixArgs(
  programOrPath: string | undefined | null,
  prefixArgs: readonly string[]
): string[] {
  if (!isReclaudeClaudeBinary(programOrPath)) {
    return [...prefixArgs]
  }
  const split = splitReclaudeClaudeArgs(prefixArgs)
  return [...split.prefixArgs, ...split.remainingArgs]
}

export function rewriteReclaudeGenerationArgs<T>(
  programOrPath: string | undefined | null,
  args: readonly T[]
): (T | string)[] {
  if (!isReclaudeClaudeBinary(programOrPath)) {
    return [...args]
  }
  const remaining: T[] = []
  let orgId: string | undefined
  let pastDoubleDash = false
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!
    if (typeof token !== 'string' || pastDoubleDash) {
      remaining.push(token)
      continue
    }
    if (token === '--') {
      pastDoubleDash = true
      remaining.push(token)
      continue
    }
    if (remaining.length === 0 && token === 'cli') {
      continue
    }
    if (token === '--org') {
      const next = args[index + 1]
      if (typeof next === 'string' && next.trim().length > 0 && !next.startsWith('-')) {
        orgId = next.trim()
        index += 1
        continue
      }
    }
    if (token.startsWith('--org=')) {
      const extracted = token.slice('--org='.length).trim()
      if (extracted.length > 0) {
        orgId = extracted
        continue
      }
    }
    remaining.push(token)
  }
  return [...(orgId ? ['--org', orgId] : []), 'cli', ...remaining]
}

export type ParsedReclaudeCommand = {
  isReclaude: boolean
  program?: string
  orgId?: string
  env?: Record<string, string>
}

function parseSingleCommandSegment(
  segment: string,
  platform: NodeJS.Platform
): ParsedReclaudeCommand {
  const cleaned = extractAgentLaunchCommand(segment).trim()
  if (!cleaned) {
    return { isReclaude: false }
  }
  const tokens = scanCommandTokens(cleaned, platform)
  const { env, rest } = extractLeadingEnvAssignments(tokens)
  const program = rest[0]
  if (!program || !isReclaudeClaudeBinary(program)) {
    return { isReclaude: false }
  }
  const { orgId } = splitReclaudeClaudeArgs(rest.slice(1))
  return {
    isReclaude: true,
    program,
    ...(orgId ? { orgId } : {}),
    ...(env ? { env } : {})
  }
}

export function parseReclaudeCommandOverride(
  commandOverride: string | undefined | null,
  platform: NodeJS.Platform = process.platform
): ParsedReclaudeCommand {
  const raw = commandOverride?.trim()
  if (!raw) {
    return { isReclaude: false }
  }
  return parseSingleCommandSegment(raw, platform)
}

export function extractReclaudeFromShellCommand(
  command: string | undefined | null,
  platform: NodeJS.Platform = process.platform
): ParsedReclaudeCommand {
  const raw = command?.trim()
  if (!raw) {
    return { isReclaude: false }
  }
  for (const segment of splitShellSegments(raw)) {
    const parsed = parseSingleCommandSegment(segment, platform)
    if (parsed.isReclaude) {
      return parsed
    }
  }
  return { isReclaude: false }
}
