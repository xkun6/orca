import { dirname, relative } from 'node:path'
import { DaemonClient } from '../transport/client/daemon-client'
import type { ExportHandoverStateResult } from '../protocol/daemon-handover-protocol'
import {
  PROTOCOL_VERSION,
  RUST_PTY_HANDOVER_PROTOCOL_VERSION
} from '../protocol/daemon-protocol-version'
import {
  classifyHandoverFailureDetail,
  describeHandoverDeclineReason,
  liveHandoverDeclineReason,
  logKeepingRunningDaemon
} from './daemon-live-handover-gate'
import { releaseDaemonAdoptionLease } from './daemon-endpoint-adoption'
import {
  abortExportedHandover,
  canHandOverWindowsSource,
  checkCanImportHandover,
  rebindCanonicalEndpoint,
  reportHandoverSucceeded,
  requestHandoverImport,
  retireLegacyHandoverSource,
  stagingEndpointsFor,
  trackHandover,
  tryRecoverAmbiguousSameProtocolHandover
} from './daemon-live-handover-rebind'
import type { DaemonProcessHandle } from './daemon-spawner'

export { liveHandoverDeclineReason }

const HANDOVER_CONNECT_TIMEOUT_MS = 5_000
const HANDOVER_RPC_TIMEOUT_MS = 15_000

export type StagedDaemonLaunchFn = (
  stagingSocketPath: string,
  stagingTokenPath: string,
  stagingPidPath: string
) => Promise<DaemonProcessHandle | null>

/**
 * Moves all live Rust-backed PTY sessions from a stale same-protocol daemon into a freshly
 * staged daemon from the current bundle, retires the stale daemon cleanly, and rebinds the
 * canonical endpoint. Returns null if handover cannot complete safely (leaving incumbent intact).
 */
export async function trySameProtocolDaemonHandover(params: {
  runtimeDir: string
  socketPath: string
  tokenPath: string
  pidPath: string
  protocolVersion?: number
  launchStaged: StagedDaemonLaunchFn
}): Promise<DaemonProcessHandle | null> {
  const declineReason = await liveHandoverDeclineReason('same-protocol', {
    runtimeDir: params.runtimeDir,
    daemonPidPath: params.pidPath
  })
  if (declineReason) {
    logKeepingRunningDaemon(declineReason)
    return null
  }
  const protocolVersion = params.protocolVersion ?? PROTOCOL_VERSION
  if (protocolVersion < RUST_PTY_HANDOVER_PROTOCOL_VERSION) {
    logKeepingRunningDaemon(`protocol v${protocolVersion} does not support live handover`)
    return null
  }
  const { stagingSocket, stagingTokenPath, stagingPidPath, cleanupStaging } = stagingEndpointsFor(
    params.runtimeDir,
    params.socketPath
  )
  const canonicalTarget = {
    socketPath: params.socketPath,
    tokenPath: params.tokenPath,
    pidPath: params.pidPath
  }
  const incumbent = new DaemonClient({ ...canonicalTarget, protocolVersion })
  let stagedHandle: DaemonProcessHandle | null = null
  let stagedClient: DaemonClient | null = null
  let exportedBundlePath: string | null = null
  let importAmbiguous = false
  let incumbentRetired = false
  let rebound = false
  let stage: 'connect' | 'staged_launch' | 'export' | 'import' | 'rebind' = 'connect'

  try {
    await incumbent.ensureConnectedWithin(HANDOVER_CONNECT_TIMEOUT_MS)
    if (!canHandOverWindowsSource(incumbent)) {
      logKeepingRunningDaemon(describeHandoverDeclineReason('windows_host_job_unreleasable'))
      incumbent.disconnect()
      return null
    }
    stage = 'staged_launch'
    stagedHandle = await params.launchStaged(stagingSocket, stagingTokenPath, stagingPidPath)
    if (!stagedHandle) {
      logKeepingRunningDaemon('staged daemon failed to start')
      trackHandover('fallback_node', 'staged_launch_failed')
      await cleanupStaging()
      incumbent.disconnect()
      return null
    }
    stage = 'connect'
    stagedClient = new DaemonClient({
      socketPath: stagingSocket,
      tokenPath: stagingTokenPath,
      protocolVersion
    })
    await stagedClient.ensureConnectedWithin(HANDOVER_CONNECT_TIMEOUT_MS)

    stage = 'export'
    const exported = await incumbent.request<ExportHandoverStateResult>(
      'exportHandoverState',
      undefined,
      HANDOVER_RPC_TIMEOUT_MS
    )
    if (!exported?.ok) {
      logKeepingRunningDaemon(describeHandoverDeclineReason(exported?.reason))
      if (exported?.reason === 'session_export_incomplete') {
        trackHandover('fallback_node', 'export_incomplete')
      }
      stagedClient.disconnect()
      incumbent.disconnect()
      releaseDaemonAdoptionLease(stagedHandle)
      await stagedHandle.shutdown().catch(() => {})
      await cleanupStaging()
      return null
    }
    exportedBundlePath = exported.bundlePath

    stage = 'import'
    const importOutcome = await requestHandoverImport(stagedClient, exported, {
      connectTimeoutMs: HANDOVER_CONNECT_TIMEOUT_MS,
      rpcTimeoutMs: HANDOVER_RPC_TIMEOUT_MS
    })
    if (importOutcome.status !== 'imported') {
      importAmbiguous = importOutcome.status === 'ambiguous'
      throw importOutcome.error
    }
    exportedBundlePath = null

    incumbentRetired = true
    await incumbent.request('completeHandoverRetirement', undefined, 5_000).catch(() => {})
    incumbent.disconnect()

    stage = 'rebind'
    await rebindCanonicalEndpoint(stagedClient, canonicalTarget)
    rebound = true
    await cleanupStaging()
    stagedClient.disconnect()
    trackHandover('handover_succeeded')
    const failedNote = importOutcome.failedCount > 0 ? `, ${importOutcome.failedCount} failed` : ''
    console.warn(
      `[daemon] Live handover completed (${importOutcome.importedCount} session${importOutcome.importedCount === 1 ? '' : 's'} transferred cleanly to updated daemon${failedNote})`
    )
    return stagedHandle
  } catch (error) {
    // Ambiguous ack recovery: finish retiring incumbent and rebind if staged already adopted sessions.
    if (
      importAmbiguous &&
      stagedClient &&
      stagedHandle &&
      !rebound &&
      (await tryRecoverAmbiguousSameProtocolHandover({
        incumbent,
        stagedClient,
        target: canonicalTarget,
        cleanupStaging,
        exportedBundlePath,
        onIncumbentRetiring: () => {
          incumbentRetired = true
          exportedBundlePath = null
        }
      }))
    ) {
      return stagedHandle
    }
    await abortExportedHandover(incumbent, exportedBundlePath, importAmbiguous)
    incumbent.disconnect()
    stagedClient?.disconnect()
    releaseDaemonAdoptionLease(stagedHandle)
    if (stagedHandle && !rebound && !incumbentRetired && !importAmbiguous) {
      await stagedHandle.shutdown().catch(() => {})
    }
    if (!incumbentRetired && !importAmbiguous) {
      await cleanupStaging()
    }
    logKeepingRunningDaemon(error instanceof Error ? error.message : String(error))
    trackHandover('fallback_node', classifyHandoverFailureDetail(error, stage))
    return null
  }
}

/**
 * Transfers all live Rust-backed PTY sessions from an older-protocol daemon (`>= v69`) directly
 * into the already-running current-protocol daemon and retires the legacy daemon cleanly.
 */
export async function tryCrossProtocolDaemonHandover(params: {
  onImported?: (launchNonce: string) => void
  legacy: { protocolVersion: number; socketPath: string; tokenPath: string; pidPath: string }
  current: { protocolVersion: number; socketPath: string; tokenPath: string }
}): Promise<'retired' | 'retained' | 'unknown' | 'skipped'> {
  const { legacy, current } = params
  const declineReason = await liveHandoverDeclineReason('cross-protocol', {
    runtimeDir: dirname(legacy.tokenPath),
    daemonPidPath: legacy.pidPath
  })
  if (
    !Number.isSafeInteger(current.protocolVersion) ||
    current.protocolVersion <= legacy.protocolVersion ||
    !relative(current.socketPath, legacy.socketPath) ||
    !relative(current.tokenPath, legacy.tokenPath) ||
    legacy.protocolVersion < RUST_PTY_HANDOVER_PROTOCOL_VERSION
  ) {
    return 'skipped'
  }
  const decline = (reason: string) => (logKeepingRunningDaemon(reason), 'skipped' as const)
  const legacyClient = new DaemonClient(legacy)
  const currentClient = new DaemonClient(current)
  let exportedBundlePath: string | null = null
  let keepExportedBundle = false
  let stage: 'connect' | 'export' | 'import' = 'connect'
  try {
    await Promise.all([
      legacyClient.ensureConnectedWithin(HANDOVER_CONNECT_TIMEOUT_MS),
      declineReason ? undefined : currentClient.ensureConnectedWithin(HANDOVER_CONNECT_TIMEOUT_MS)
    ])
    if (legacyClient.getDaemonIdentity()?.retainedForChats) {
      return 'retained'
    }
    const skip =
      declineReason ??
      (!canHandOverWindowsSource(legacyClient)
        ? describeHandoverDeclineReason('windows_host_job_unreleasable')
        : null)
    if (skip) {
      return decline(skip)
    }
    stage = 'export'
    const canImport = await checkCanImportHandover(currentClient)
    if (!canImport?.ok) {
      return decline(describeHandoverDeclineReason(canImport?.reason))
    }
    const launchNonce = legacyClient.getDaemonIdentity()?.launchNonce
    const exported = await legacyClient.request<ExportHandoverStateResult>(
      'exportHandoverState',
      { targetProtocolVersion: current.protocolVersion },
      HANDOVER_RPC_TIMEOUT_MS
    )
    if (!exported?.ok) {
      if (exported?.reason === 'session_export_incomplete') {
        trackHandover('fallback_node', 'export_incomplete')
      }
      return decline(describeHandoverDeclineReason(exported?.reason))
    }
    exportedBundlePath = exported.bundlePath
    stage = 'import'
    const importOutcome = await requestHandoverImport(currentClient, exported, {
      connectTimeoutMs: HANDOVER_CONNECT_TIMEOUT_MS,
      rpcTimeoutMs: HANDOVER_RPC_TIMEOUT_MS
    })
    if (importOutcome.status !== 'imported') {
      keepExportedBundle = importOutcome.status === 'ambiguous'
      throw importOutcome.error
    }
    exportedBundlePath = null
    if (launchNonce) {
      params.onImported?.(launchNonce)
    }
    const status = await retireLegacyHandoverSource(legacyClient, legacy, launchNonce)
    const versions = { fromVersion: legacy.protocolVersion, toVersion: current.protocolVersion }
    reportHandoverSucceeded(importOutcome, versions)
    return status
  } catch (error) {
    await abortExportedHandover(legacyClient, exportedBundlePath, keepExportedBundle)
    const detail = classifyHandoverFailureDetail(error, stage)
    // Pre-claim private_host_active from older targets lacking canImportHandover (or a TOCTOU race) is an expected decline.
    if (stage === 'import' && !keepExportedBundle && detail === 'private_host_active') {
      return decline(describeHandoverDeclineReason('private_host_active'))
    }
    trackHandover('fallback_node', detail)
    console.warn(
      `[daemon] Cross-protocol live handover v${legacy.protocolVersion} -> v${current.protocolVersion} skipped:`,
      error
    )
    return 'skipped'
  } finally {
    legacyClient.disconnect()
    currentClient.disconnect()
  }
}
