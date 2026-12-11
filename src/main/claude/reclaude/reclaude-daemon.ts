import { spawnProcess } from '@orca/process-host'
import path from 'node:path'
import { overlayEnvironmentVariables } from '../../../shared/shell/launch/environment-overlay'
import { resolveExecutableCommandAsync } from '../../../shared/shell/command-resolution/node-cli-command-async-resolution'
import { isReclaudeClaudeBinary, parseReclaudeCommandOverride } from './reclaude-claude-args'
import {
  buildReclaudeDaemonEnv,
  DAEMON_TCP_PROBE_TIMEOUT_MS,
  probeLoopbackPort,
  readEnvValue,
  readStateDaemonPorts,
  reclaudeDataDirKey,
  resolveLiveReclaudeProxyUrl,
  resolveReclaudeDataDir,
  resolveReclaudeHomeFromEnv
} from './reclaude-daemon-state'

export { buildReclaudeDaemonEnv, resolveLiveReclaudeProxyUrl, resolveReclaudeDataDir }

export type ReclaudeDaemonEnsureStatus = 'not-reclaude' | 'already-running' | 'started' | 'failed'

const DAEMON_START_TIMEOUT_MS = 8_000
const DAEMON_POST_START_ATTEMPTS = 10
const DAEMON_POST_START_INTERVAL_MS = 100

const inFlightStarts = new Map<string, Promise<ReclaudeDaemonEnsureStatus>>()

export type ReclaudeDaemonEnsureOptions = {
  userHome?: string
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  configuredProgram?: string
  platform?: NodeJS.Platform
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

async function resolveReclaudeBinary(
  programOrPath: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): Promise<string | null> {
  const trimmed = programOrPath.trim().replace(/^["']+|["']+$/g, '')
  if (!trimmed) {
    return null
  }
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const homePath = resolveReclaudeHomeFromEnv(env, platform)
  const expanded =
    homePath && (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\'))
      ? pathApi.join(homePath, trimmed.slice(2))
      : trimmed
  if (pathApi.isAbsolute(expanded)) {
    return expanded
  }
  return resolveExecutableCommandAsync(expanded, {
    platform,
    pathEnv: readEnvValue(env, 'PATH', platform) ?? null,
    ...(homePath ? { homePath } : {})
  })
}

/**
 * Spawn `rec service start` detached outside Orca's per-session Job Objects and taskkill trees
 * so the shared Reclaude local proxy daemon survives probe/session teardown.
 */
function runDetachedServiceStart(
  binaryPath: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    let child: ReturnType<typeof spawnProcess> | undefined
    const onError = (error: Error): void => finish(false, error.message)
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void =>
      finish(code === 0, code === 0 ? undefined : `exit=${code ?? signal ?? 'unknown'}`)
    const finish = (ok: boolean, detail?: string): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      // Keep the idempotent `error` listener attached so a late error after timeout never crashes the host.
      child?.off('exit', onExit)
      if (!ok && detail) {
        console.warn(`[reclaude] detached \`service start\` failed (${detail}): ${binaryPath}`)
      }
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false, `timed out after ${timeoutMs}ms`), timeoutMs)
    timer.unref?.()
    try {
      child = spawnProcess({
        program: binaryPath,
        args: ['service', 'start'],
        env,
        stdio: 'ignore',
        detached: true
      })
      child.unref()
      child.on('error', onError)
      child.once('exit', onExit)
    } catch (error) {
      finish(false, error instanceof Error ? error.message : String(error))
    }
  })
}

export function awaitWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort: T
): Promise<T> {
  if (!signal) {
    return promise
  }
  if (signal.aborted) {
    return Promise.resolve(onAbort)
  }
  return new Promise((resolve) => {
    const abort = (): void => resolve(onAbort)
    signal.addEventListener('abort', abort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', abort)
        resolve(value)
      },
      () => {
        signal.removeEventListener('abort', abort)
        resolve(onAbort)
      }
    )
  })
}

async function waitForDaemonPortReady(dataDir: string): Promise<boolean> {
  for (let attempt = 0; attempt < DAEMON_POST_START_ATTEMPTS; attempt += 1) {
    const { activePort } = await readStateDaemonPorts(dataDir)
    if (activePort !== null && (await probeLoopbackPort(activePort, DAEMON_TCP_PROBE_TIMEOUT_MS))) {
      return true
    }
    if (attempt + 1 < DAEMON_POST_START_ATTEMPTS) {
      await delayMs(DAEMON_POST_START_INTERVAL_MS)
    }
  }
  return false
}

/**
 * Ensure the shared Reclaude proxy daemon is running outside any Orca-owned job or probe tree.
 * Best-effort: never throws. Aborting a caller's signal stops waiting immediately without
 * canceling a shared in-flight start needed by concurrent callers.
 */
export async function ensureReclaudeDaemonRunning(
  programOrPath: string | undefined | null,
  options: ReclaudeDaemonEnsureOptions = {}
): Promise<ReclaudeDaemonEnsureStatus> {
  if (
    !isReclaudeClaudeBinary(programOrPath) &&
    !isReclaudeClaudeBinary(options.configuredProgram)
  ) {
    return 'not-reclaude'
  }
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const dataDir = resolveReclaudeDataDir(options.userHome, env, platform)
  const key = reclaudeDataDirKey(dataDir, platform)
  const existing = inFlightStarts.get(key)
  if (existing) {
    return awaitWithSignal(existing, options.signal, 'failed')
  }
  if (options.signal?.aborted) {
    return 'failed'
  }
  try {
    const { activePort } = await readStateDaemonPorts(dataDir)
    if (
      activePort !== null &&
      (await probeLoopbackPort(activePort, DAEMON_TCP_PROBE_TIMEOUT_MS, { signal: options.signal }))
    ) {
      return 'already-running'
    }
    if (options.signal?.aborted) {
      return 'failed'
    }
    // Resolve per caller before entering inFlightStarts so a caller missing PATH cannot poison one with an absolute path.
    const program = programOrPath?.trim() || options.configuredProgram?.trim() || ''
    const binaryPath = await resolveReclaudeBinary(program, env, platform).catch(() => null)
    if (options.signal?.aborted) {
      return 'failed'
    }
    const raced = inFlightStarts.get(key)
    if (raced) {
      return await awaitWithSignal(raced, options.signal, 'failed')
    }
    if (!binaryPath) {
      console.warn(`[reclaude] unable to resolve executable for detached start: ${program}`)
      return 'failed'
    }
    const task = (async (): Promise<ReclaudeDaemonEnsureStatus> => {
      try {
        // Re-check after binary resolution in case a sibling caller already started and finished.
        const latest = await readStateDaemonPorts(dataDir)
        if (
          latest.activePort !== null &&
          (await probeLoopbackPort(latest.activePort, DAEMON_TCP_PROBE_TIMEOUT_MS))
        ) {
          return 'already-running'
        }
        const daemonEnv = buildReclaudeDaemonEnv(env, dataDir, latest.knownPorts, platform)
        const started = await runDetachedServiceStart(
          binaryPath,
          daemonEnv,
          DAEMON_START_TIMEOUT_MS
        )
        if (!started) {
          return 'failed'
        }
        const ready = await waitForDaemonPortReady(dataDir)
        if (!ready) {
          console.warn(`[reclaude] daemon port not reachable after \`service start\` in ${dataDir}`)
          return 'failed'
        }
        return 'started'
      } catch {
        return 'failed'
      }
    })().finally(() => {
      if (inFlightStarts.get(key) === task) {
        inFlightStarts.delete(key)
      }
    })
    inFlightStarts.set(key, task)
    return await awaitWithSignal(task, options.signal, 'failed')
  } catch {
    return 'failed'
  }
}

export function ensureReclaudeDaemonWithTimeout(
  programOrPath: string | undefined | null,
  env: NodeJS.ProcessEnv | undefined,
  timeoutMs: number
): Promise<ReclaudeDaemonEnsureStatus> {
  if (!isReclaudeClaudeBinary(programOrPath)) {
    return Promise.resolve('not-reclaude')
  }
  return ensureReclaudeDaemonRunning(programOrPath, { env, signal: AbortSignal.timeout(timeoutMs) })
}

export function ensureReclaudeDaemonRunningForCommandOverride(
  commandOverride: string | undefined | null,
  options: ReclaudeDaemonEnsureOptions = {}
): Promise<ReclaudeDaemonEnsureStatus> {
  const platform = options.platform ?? process.platform
  const parsed = parseReclaudeCommandOverride(commandOverride, platform)
  if (!parsed.isReclaude || !parsed.program) {
    return Promise.resolve('not-reclaude')
  }
  const baseEnv = options.env ?? process.env
  const env = parsed.env ? overlayEnvironmentVariables(baseEnv, parsed.env, platform) : baseEnv
  return ensureReclaudeDaemonRunning(parsed.program, { ...options, env })
}
