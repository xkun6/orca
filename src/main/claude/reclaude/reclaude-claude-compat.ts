import type { Dirent } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { readUserClaudeConfigDir } from '../../claude-accounts/profiles/claude-profile-paths'
import {
  isReclaudeClaudeBinary,
  parseReclaudeCommandOverride,
  splitReclaudeClaudeArgs
} from './reclaude-claude-args'

export {
  isReclaudeClaudeBinary,
  parseReclaudeCommandOverride,
  rewriteReclaudeClaudePrefixArgs,
  splitReclaudeClaudeArgs,
  type ReclaudeClaudeArgsSplit
} from './reclaude-claude-args'

const CACHE_TTL_MS = 5_000
const configDirCache = new Map<string, { value: string | undefined; expiresAt: number }>()
const inFlightResolutions = new Map<string, Promise<string | undefined>>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function resolveReclaudeDataDir(
  userHome?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const explicitDataDir = env.RECLAUDE_DATA_DIR?.trim()
  if (explicitDataDir) {
    return path.resolve(explicitDataDir)
  }
  const resolvedHome = userHome?.trim() || env.USERPROFILE?.trim() || env.HOME?.trim() || homedir()
  return path.join(resolvedHome, '.rec')
}

type DiskBinding = { deviceId: number; orgId?: string | number; accountDir: string }

async function readClaudeDiskBindingsAsync(dataDir: string): Promise<{
  currentId: number | null
  currentExists: boolean
  bindings: DiskBinding[]
}> {
  const identityDir = path.join(dataDir, 'claude')
  const accountsDir = path.join(identityDir, 'accounts')
  let entries: Dirent[]
  try {
    entries = await readdir(accountsDir, { withFileTypes: true })
  } catch {
    return { currentId: null, currentExists: false, bindings: [] }
  }
  const bindings: DiskBinding[] = []
  await Promise.all(
    entries.map(async (entry) => {
      if (!entry.isDirectory() || !/^[1-9]\d*$/.test(entry.name)) {
        return
      }
      const deviceId = Number.parseInt(entry.name, 10)
      const accountDir = path.join(accountsDir, entry.name)
      try {
        const parsed: unknown = JSON.parse(
          await readFile(path.join(accountDir, 'device.json'), 'utf8')
        )
        if (!isRecord(parsed) || Number(parsed.device_id) !== deviceId) {
          return
        }
        if (parsed.platform && parsed.platform !== 'claude') {
          return
        }
        const orgId =
          typeof parsed.org_id === 'string' || typeof parsed.org_id === 'number'
            ? parsed.org_id
            : undefined
        bindings.push({ deviceId, orgId, accountDir })
      } catch {
        // Ignore corrupt/partial device.json entries.
      }
    })
  )
  bindings.sort((a, b) => a.deviceId - b.deviceId)
  let currentId: number | null = null
  let currentExists = false
  try {
    const rawCurrent = (await readFile(path.join(identityDir, 'current'), 'utf8')).trim()
    currentExists = true
    if (/^[1-9]\d*$/.test(rawCurrent)) {
      currentId = Number.parseInt(rawCurrent, 10)
    }
  } catch {
    currentExists = false
  }
  return { currentId, currentExists, bindings }
}

function selectBinding(
  scan: { currentId: number | null; currentExists: boolean; bindings: DiskBinding[] },
  orgId: string | undefined
): DiskBinding | null {
  if (orgId && orgId.trim().length > 0) {
    const target = orgId.trim()
    const matched = scan.bindings.filter((b) => String(b.orgId ?? '') === target)
    return matched.length <= 1
      ? (matched[0] ?? null)
      : (matched.find((b) => b.deviceId === scan.currentId) ?? matched[0]!)
  }
  if (scan.currentId !== null) {
    return scan.bindings.find((b) => b.deviceId === scan.currentId) ?? null
  }
  return !scan.currentExists && scan.bindings.length === 1 ? scan.bindings[0]! : null
}

async function resolveBindingConfigDirAsync(
  orgId: string | undefined,
  userHome?: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<string | undefined> {
  const dataDir = resolveReclaudeDataDir(userHome, env)
  const cacheKey = `${dataDir}\0${orgId ?? ''}`
  const existing = inFlightResolutions.get(cacheKey)
  if (existing) {
    return existing
  }
  const task = (async () => {
    const binding = selectBinding(await readClaudeDiskBindingsAsync(dataDir), orgId)
    const value = binding ? path.join(binding.accountDir, 'config') : undefined
    configDirCache.set(cacheKey, { value, expiresAt: Date.now() + CACHE_TTL_MS })
    return value
  })().finally(() => inFlightResolutions.delete(cacheKey))
  inFlightResolutions.set(cacheKey, task)
  return task
}

export async function resolveReclaudeClaudeConfigDirAsync(
  commandOverride: string | undefined | null,
  userHome?: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<string | undefined> {
  const parsed = parseReclaudeCommandOverride(commandOverride)
  return parsed.isReclaude ? resolveBindingConfigDirAsync(parsed.orgId, userHome, env) : undefined
}

export async function resolveReclaudeClaudeConfigDirFromProgramAndArgsAsync(
  programOrPath: string | undefined | null,
  prefixArgs: readonly string[],
  userHome?: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<string | undefined> {
  if (!isReclaudeClaudeBinary(programOrPath)) {
    return undefined
  }
  return resolveBindingConfigDirAsync(splitReclaudeClaudeArgs(prefixArgs).orgId, userHome, env)
}

export function getCachedReclaudeClaudeConfigDir(
  commandOverride: string | undefined | null,
  userHome?: string,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const parsed = parseReclaudeCommandOverride(commandOverride)
  if (!parsed.isReclaude) {
    return undefined
  }
  const dataDir = resolveReclaudeDataDir(userHome, env)
  const cacheKey = `${dataDir}\0${parsed.orgId ?? ''}`
  const cached = configDirCache.get(cacheKey)
  if (!cached || cached.expiresAt <= Date.now()) {
    void resolveBindingConfigDirAsync(parsed.orgId, userHome, env)
  }
  return cached?.value
}

type ClaudeRouterOverrideSettings = {
  agentCmdOverrides?: { claude?: string }
  agentDefaultEnv?: { claude?: Record<string, string> }
}

export function resolveEffectiveClaudeUserConfigDir(
  env: NodeJS.ProcessEnv,
  settings: ClaudeRouterOverrideSettings,
  userHome: string
): string | undefined {
  return (
    readUserClaudeConfigDir(env) ||
    settings.agentDefaultEnv?.claude?.CLAUDE_CONFIG_DIR?.trim() ||
    getCachedReclaudeClaudeConfigDir(settings.agentCmdOverrides?.claude, userHome, env)
  )
}

export async function refreshEffectiveReclaudeConfigDir(
  env: NodeJS.ProcessEnv,
  settings: ClaudeRouterOverrideSettings,
  userHome: string
): Promise<void> {
  if (readUserClaudeConfigDir(env) || settings.agentDefaultEnv?.claude?.CLAUDE_CONFIG_DIR?.trim()) {
    return
  }
  await resolveReclaudeClaudeConfigDirAsync(
    settings.agentCmdOverrides?.claude,
    userHome,
    env
  ).catch(() => {})
}
