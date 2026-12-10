import type { ClaudeProfileRouter } from './claude-profile-router'
import type { ClaudeEnvPatch } from '../../runtime-auth/environment'
import type { ClaudeRuntimeAuthPreparation } from '../../runtime-auth/runtime-auth-types'
import { HOST_SYSTEM_DEFAULT_USAGE_IDS } from '../../../../shared/agent-accounts/host-system-default-usage'
import {
  CLAUDE_INJECTED_CONFIG_DIR_ENV,
  CLAUDE_PROFILE_POINTER_ENV,
  CLAUDE_PROFILE_SETUP_FAILED_MESSAGE,
  CLAUDE_USER_CONFIG_DIR_ENV
} from '../../../../shared/agent-accounts/claude/claude-profile-routing'
import type { ClaudeProfileSetupReport } from '../setup/claude-profile-setup'
import type { ClaudeAccountSelectionTarget } from '../../selection/runtime-selection'
import { readUserClaudeConfigDirAsSet, type ClaudeProfileDescriptor } from '../claude-profile-paths'
import { wslClaudeProfilePointer } from '../wsl/claude-profile-wsl-paths'

/** Usage reads use the same login route as account launches. */
export function claudeAccountUsagePreparation(
  router: Pick<ClaudeProfileRouter, 'coveredBySystemDefault' | 'systemDefaultHome' | 'accountHome'>,
  accountId: string
): ClaudeRuntimeAuthPreparation {
  if (
    accountId === HOST_SYSTEM_DEFAULT_USAGE_IDS.claude ||
    router.coveredBySystemDefault(accountId)
  ) {
    // Setting CLAUDE_CONFIG_DIR for System default changes its Keychain identity.
    return {
      configDir: router.systemDefaultHome(),
      envPatch: {},
      provenance: 'system',
      // An email-only login match is not proof this is the saved account's own reading.
      readingAccount: { accountId: null, runtime: 'host', wslDistro: null }
    }
  }
  const home = router.accountHome(accountId)
  return {
    configDir: home,
    envPatch: { CLAUDE_CONFIG_DIR: home },
    provenance: `profile:${accountId}`,
    readingAccount: { accountId, runtime: 'host', wslDistro: null }
  }
}

export function claudeHostLaunchEnv(
  pointerPath: string,
  routedHome: string | null
): ClaudeEnvPatch {
  return {
    [CLAUDE_PROFILE_POINTER_ENV]: pointerPath,
    // Preserve the user's inherited CLAUDE_CONFIG_DIR for System default.
    ...(routedHome
      ? { CLAUDE_CONFIG_DIR: routedHome, [CLAUDE_INJECTED_CONFIG_DIR_ENV]: routedHome }
      : {})
  }
}

export async function prepareClaudeAccountHome(
  profile: ClaudeProfileDescriptor,
  setUp: (profile: ClaudeProfileDescriptor) => Promise<ClaudeProfileSetupReport>
): Promise<string> {
  const report = await setUp(profile).catch(() => null)
  if (report?.outcome !== 'prepared') {
    throw new Error(CLAUDE_PROFILE_SETUP_FAILED_MESSAGE)
  }
  return profile.home
}

export function claudeHostTerminalEnv(
  args: {
    dataRoot: string
    pointerPath: string
    env: NodeJS.ProcessEnv
    envResolved: boolean
    writePointer: () => boolean
    routedProfile: () => ClaudeProfileDescriptor | null
    setUpInBackground: (profile: ClaudeProfileDescriptor) => void
    launchEnv: () => ClaudeEnvPatch
  },
  target?: ClaudeAccountSelectionTarget
): ClaudeEnvPatch {
  // Pass the pointer without waiting on the guest.
  if (target?.runtime === 'wsl') {
    return { [CLAUDE_PROFILE_POINTER_ENV]: `~/${wslClaudeProfilePointer(args.dataRoot)}` }
  }
  // Save the user's value so the shell function can restore it on System default.
  const userConfigDir = readUserClaudeConfigDirAsSet(args.env)
  const base: ClaudeEnvPatch = {
    [CLAUDE_PROFILE_POINTER_ENV]: args.pointerPath,
    ...(userConfigDir ? { [CLAUDE_USER_CONFIG_DIR_ENV]: userConfigDir } : {})
  }
  // Defer routing until the shell env resolves; the shell function will read the updated pointer.
  if (!args.envResolved) {
    return base
  }
  try {
    args.writePointer()
    // Refresh without delaying terminal creation.
    const profile = args.routedProfile()
    if (profile) {
      args.setUpInBackground(profile)
    }
    return { ...base, ...args.launchEnv() }
  } catch {
    return base
  }
}

export function claudeHostLaunchPreparation(
  router: Pick<ClaudeProfileRouter, 'routedHome' | 'systemDefaultHome' | 'launchEnv'>,
  profile: ClaudeProfileDescriptor | null
): ClaudeRuntimeAuthPreparation {
  const home = router.routedHome()
  return {
    configDir: home ?? router.systemDefaultHome(),
    runtime: 'host',
    wslDistro: null,
    wslLinuxConfigDir: null,
    envPatch: router.launchEnv(),
    provenance: home ? `profile:${profile?.accountId}` : 'system',
    readingAccount: {
      accountId: home && profile ? profile.accountId : null,
      runtime: 'host',
      wslDistro: null
    }
  }
}
