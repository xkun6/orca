import { cleanCloudServiceOrigin } from '../../../../shared/network/cloud-service-url'

export const DEFAULT_FORK_RELAY_DIRECTOR_URL = 'https://orca.mcplugin.top'
export const DEFAULT_FORK_LOCKED_RELAY_SESSION = '6a45b49c-98e7-4f4a-9daf-ec309ab53cd6'

export type LockedRelayConfig = {
  directorUrl: string
  sessionToken: string
}

function isExplicitlyDisabled(value: string | undefined): boolean {
  if (value === undefined) {
    return false
  }
  const normalized = value.trim().toLowerCase()
  return normalized === '0' || normalized === 'false' || normalized === 'off'
}

/**
 * Default fork relay pins both director URL and bearer session token without Orca Cloud sign-in.
 * Override via ORCA_RELAY_URL / ORCA_RELAY_TOKEN (or ORCA_RELAY_SESSION_TOKEN / ORCA_RELAY_SESSION),
 * or disable with ORCA_RELAY_LOCKED=0 or an explicit empty ORCA_RELAY_TOKEN.
 */
export function resolveLockedRelayConfig(
  env: NodeJS.ProcessEnv = process.env,
  allowLoopbackHttp = false
): LockedRelayConfig | null {
  if (isExplicitlyDisabled(env.ORCA_RELAY_LOCKED)) {
    return null
  }
  const explicitToken =
    env.ORCA_RELAY_TOKEN !== undefined
      ? env.ORCA_RELAY_TOKEN
      : env.ORCA_RELAY_SESSION_TOKEN !== undefined
        ? env.ORCA_RELAY_SESSION_TOKEN
        : env.ORCA_RELAY_SESSION
  if (explicitToken !== undefined && explicitToken.trim() === '') {
    return null
  }
  const directorUrl =
    cleanCloudServiceOrigin(env.ORCA_RELAY_URL, allowLoopbackHttp) ??
    DEFAULT_FORK_RELAY_DIRECTOR_URL
  const sessionToken = explicitToken?.trim() || DEFAULT_FORK_LOCKED_RELAY_SESSION
  return { directorUrl, sessionToken }
}
