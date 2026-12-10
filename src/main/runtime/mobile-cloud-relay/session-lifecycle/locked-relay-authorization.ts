import { isPackagedOrcaBuild } from '../../../orca-profiles/cloud-auth/profile-cloud-auth-config'
import { resolveLockedRelayConfig } from '../authentication/locked-relay-config'
import { exchangeRelayAuthorization, type RelayAuthorization } from '../director/relay-http-client'
import type { RelaySessionBrokerOptions } from './relay-session-broker-contract'

export function isLockedRelayBrokerOptions(
  options: Pick<RelaySessionBrokerOptions, 'accessToken' | 'identity'>,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const locked = resolveLockedRelayConfig(env, !isPackagedOrcaBuild())
  return (
    locked !== null &&
    options.accessToken === locked.sessionToken &&
    options.identity.userId === locked.sessionToken
  )
}

export function resolveInitialRelayAuthorization(
  options: Pick<
    RelaySessionBrokerOptions,
    'authConfig' | 'accessToken' | 'identity' | 'keypair' | 'fetch'
  >,
  accessToken: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<RelayAuthorization> {
  if (isLockedRelayBrokerOptions(options, env)) {
    return Promise.resolve({ relayToken: accessToken, expiresAt: Number.MAX_SAFE_INTEGER })
  }
  return exchangeRelayAuthorization({
    endpoint: options.authConfig.relayTokenEndpoint,
    accessToken,
    keypair: options.keypair,
    fetch: options.fetch
  })
}
