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

function scanCommandTokens(raw: string): string[] {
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
      if (quote) {
        if (ch === '\\' && i + 1 < raw.length && (raw[i + 1] === quote || raw[i + 1] === '\\')) {
          value += raw[i + 1]!
          i += 2
        } else if (ch === quote) {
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
      } else if (ch === '\\' && i + 1 < raw.length && /\s|["']/.test(raw[i + 1]!)) {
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

export type ReclaudeClaudeArgsSplit = {
  orgId?: string
  orgArgs: string[]
  prefixArgs: string[]
  remainingArgs: string[]
}

/** Extract `--org <id>` / `--org=<id>` and normalize leading `cli` so flags forward to Claude Code. */
export function splitReclaudeClaudeArgs(args: readonly string[]): ReclaudeClaudeArgsSplit {
  const remainingArgs: string[] = []
  let orgId: string | undefined
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!
    if (remainingArgs.length === 0 && token === 'cli') {
      continue
    }
    if (token === '--org') {
      const next = args[index + 1]
      if (next && next.trim().length > 0 && !next.startsWith('-')) {
        orgId = next.trim()
        index += 1
      }
      continue
    }
    if (token.startsWith('--org=')) {
      const extracted = token.slice('--org='.length).trim()
      if (extracted.length > 0) {
        orgId = extracted
      }
      continue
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

export function parseReclaudeCommandOverride(commandOverride: string | undefined | null): {
  isReclaude: boolean
  orgId?: string
} {
  const raw = commandOverride?.trim()
  if (!raw) {
    return { isReclaude: false }
  }
  const tokens = scanCommandTokens(raw)
  if (!isReclaudeClaudeBinary(tokens[0])) {
    return { isReclaude: false }
  }
  const { orgId } = splitReclaudeClaudeArgs(tokens.slice(1))
  return { isReclaude: true, ...(orgId ? { orgId } : {}) }
}
