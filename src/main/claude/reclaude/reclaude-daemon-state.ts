import { readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import path from 'node:path'

export const DAEMON_TCP_PROBE_TIMEOUT_MS = 300

const PROXY_ENV_KEYS_UPPER = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'])
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export function readEnvValue(
  env: NodeJS.ProcessEnv | undefined,
  name: string,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  if (!env) {
    return undefined
  }
  const exact = env[name]
  if (exact !== undefined) {
    return exact
  }
  if (platform !== 'win32') {
    return undefined
  }
  const target = name.toUpperCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === target && value !== undefined) {
      return value
    }
  }
  return undefined
}

export function resolveReclaudeHomeFromEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  return platform === 'win32'
    ? readEnvValue(env, 'USERPROFILE', platform)?.trim() ||
        readEnvValue(env, 'HOME', platform)?.trim()
    : readEnvValue(env, 'HOME', platform)?.trim() ||
        readEnvValue(env, 'USERPROFILE', platform)?.trim()
}

export function resolveReclaudeDataDir(
  userHome?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const explicitDataDir = readEnvValue(env, 'RECLAUDE_DATA_DIR', platform)?.trim()
  if (explicitDataDir) {
    return pathApi.resolve(explicitDataDir)
  }
  const resolvedHome = userHome?.trim() || resolveReclaudeHomeFromEnv(env, platform) || homedir()
  return pathApi.resolve(resolvedHome, '.rec')
}

export function reclaudeDataDirKey(
  dataDir: string,
  platform: NodeJS.Platform = process.platform
): string {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const normalized = pathApi.resolve(dataDir)
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validPort(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535
    ? value
    : null
}

export async function readStateDaemonPorts(dataDir: string): Promise<{
  activePort: number | null
  knownPorts: ReadonlySet<number>
}> {
  const knownPorts = new Set<number>()
  try {
    const parsed: unknown = JSON.parse(await readFile(path.join(dataDir, 'state.json'), 'utf8'))
    if (!isRecord(parsed)) {
      return { activePort: null, knownPorts }
    }
    const lastPort = validPort(parsed.last_port)
    if (lastPort !== null) {
      knownPorts.add(lastPort)
    }
    const lastTransparentPort = validPort(parsed.last_transparent_port)
    if (lastTransparentPort !== null) {
      knownPorts.add(lastTransparentPort)
    }
    if (!isRecord(parsed.daemon)) {
      return { activePort: null, knownPorts }
    }
    const daemonPort = validPort(parsed.daemon.port)
    if (daemonPort !== null) {
      knownPorts.add(daemonPort)
    }
    const transparentPort = validPort(parsed.daemon.transparent_port)
    if (transparentPort !== null) {
      knownPorts.add(transparentPort)
    }
    return {
      activePort: parsed.daemon.running === true ? daemonPort : null,
      knownPorts
    }
  } catch {
    return { activePort: null, knownPorts }
  }
}

export function probeLoopbackPort(
  port: number,
  timeoutMs: number,
  options?: { host?: string; signal?: AbortSignal }
): Promise<boolean> {
  const signal = options?.signal
  if (signal?.aborted) {
    return Promise.resolve(false)
  }
  return new Promise((resolve) => {
    let settled = false
    const host = options?.host ?? '127.0.0.1'
    const socket = createConnection({ host, port })
    const onAbort = (): void => finish(false)
    const finish = (reachable: boolean): void => {
      if (settled) {
        return
      }
      settled = true
      signal?.removeEventListener('abort', onAbort)
      socket.removeAllListeners()
      socket.destroy()
      resolve(reachable)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

function parseProxyUrl(rawUrl: string): URL | null {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    return null
  }
  try {
    return new URL(trimmed.includes('://') ? trimmed : `http://${trimmed}`)
  } catch {
    return null
  }
}

function effectivePort(parsed: URL): number | null {
  if (parsed.port) {
    return validPort(Number.parseInt(parsed.port, 10))
  }
  if (parsed.protocol === 'http:') {
    return 80
  }
  if (parsed.protocol === 'https:') {
    return 443
  }
  return null
}

function isReclaudeLoopbackProxy(rawUrl: string, knownPorts: ReadonlySet<number>): boolean {
  if (knownPorts.size === 0) {
    return false
  }
  const parsed = parseProxyUrl(rawUrl)
  if (!parsed) {
    return false
  }
  const port = effectivePort(parsed)
  return port !== null && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()) && knownPorts.has(port)
}

export function isLoopbackProxyUrl(rawUrl: string): boolean {
  const parsed = parseProxyUrl(rawUrl)
  return parsed !== null && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
}

function isPathInsideDir(candidate: string, dir: string, platform: NodeJS.Platform): boolean {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const resolvedCandidate = pathApi.resolve(candidate)
  const resolvedDir = pathApi.resolve(dir)
  const rel =
    platform === 'win32'
      ? pathApi.relative(resolvedDir.toLowerCase(), resolvedCandidate.toLowerCase())
      : pathApi.relative(resolvedDir, resolvedCandidate)
  return (
    rel !== '' && rel !== '..' && !rel.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(rel)
  )
}

/** Strip per-session Orca/Claude env and Reclaude self-proxy vars while preserving user upstream proxies. */
export function buildReclaudeDaemonEnv(
  env: NodeJS.ProcessEnv,
  dataDir: string,
  knownPorts: ReadonlySet<number>,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      continue
    }
    const upper = key.toUpperCase()
    if (
      upper === 'CLAUDE_CONFIG_DIR' ||
      upper.startsWith('CLAUDE_CODE_') ||
      upper.startsWith('ORCA_')
    ) {
      continue
    }
    if (upper === 'NODE_EXTRA_CA_CERTS' && isPathInsideDir(value, dataDir, platform)) {
      continue
    }
    if (PROXY_ENV_KEYS_UPPER.has(upper) && isReclaudeLoopbackProxy(value, knownPorts)) {
      continue
    }
    clean[key] = value
  }
  return clean
}

/**
 * When a Reclaude account's settings.json points at a dead loopback proxy port alongside
 * `<dataDir>/ca.pem`, redirect usage requests to the live daemon port from sibling `state.json`.
 * Never redirects away from a currently reachable proxy port (fail-closed).
 */
export async function resolveLiveReclaudeProxyUrl(
  proxyUrlStr: string,
  extraCaCertsPath: string,
  signal?: AbortSignal
): Promise<string> {
  if (signal?.aborted || path.basename(extraCaCertsPath).toLowerCase() !== 'ca.pem') {
    return proxyUrlStr
  }
  let parsed: URL
  try {
    parsed = new URL(proxyUrlStr)
  } catch {
    return proxyUrlStr
  }
  const hostLower = parsed.hostname.toLowerCase()
  if (
    parsed.protocol !== 'http:' ||
    !LOOPBACK_HOSTS.has(hostLower) ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    !parsed.port
  ) {
    return proxyUrlStr
  }
  const currentPort = validPort(Number.parseInt(parsed.port, 10))
  if (currentPort === null) {
    return proxyUrlStr
  }
  const probeHost = hostLower === '::1' || hostLower === '[::1]' ? '::1' : '127.0.0.1'
  // Never hijack a live local proxy (e.g. user-configured Clash or mitmproxy).
  if (
    await probeLoopbackPort(currentPort, DAEMON_TCP_PROBE_TIMEOUT_MS, { host: probeHost, signal })
  ) {
    return proxyUrlStr
  }
  if (signal?.aborted) {
    return proxyUrlStr
  }
  const { activePort } = await readStateDaemonPorts(path.dirname(extraCaCertsPath))
  if (activePort === null || activePort === currentPort) {
    return proxyUrlStr
  }
  if (!(await probeLoopbackPort(activePort, DAEMON_TCP_PROBE_TIMEOUT_MS, { signal }))) {
    return proxyUrlStr
  }
  parsed.hostname = '127.0.0.1'
  parsed.port = String(activePort)
  return parsed.href.replace(/\/$/, '')
}
