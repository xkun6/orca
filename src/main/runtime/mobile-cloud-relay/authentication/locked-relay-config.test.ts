import { describe, expect, it, vi } from 'vitest'
import { getOrcaCloudAuthConfig } from '../../../orca-profiles/cloud-auth/profile-cloud-auth-config'
import {
  isLockedRelayBrokerOptions,
  resolveInitialRelayAuthorization
} from '../session-lifecycle/locked-relay-authorization'
import {
  DEFAULT_FORK_LOCKED_RELAY_SESSION,
  DEFAULT_FORK_RELAY_DIRECTOR_URL,
  resolveLockedRelayConfig
} from './locked-relay-config'

describe('locked-relay-config', () => {
  it('defaults to the fork relay director URL and locked session token', () => {
    expect(resolveLockedRelayConfig({}, false)).toEqual({
      directorUrl: DEFAULT_FORK_RELAY_DIRECTOR_URL,
      sessionToken: DEFAULT_FORK_LOCKED_RELAY_SESSION
    })
  })

  it('supports env overrides and explicit disable flags', () => {
    expect(
      resolveLockedRelayConfig(
        {
          ORCA_RELAY_URL: 'https://relay.example.test/',
          ORCA_RELAY_TOKEN: 'custom-token-123'
        },
        false
      )
    ).toEqual({
      directorUrl: 'https://relay.example.test',
      sessionToken: 'custom-token-123'
    })

    expect(
      resolveLockedRelayConfig({ ORCA_RELAY_SESSION_TOKEN: 'session-token-456' }, false)
    ).toEqual({
      directorUrl: DEFAULT_FORK_RELAY_DIRECTOR_URL,
      sessionToken: 'session-token-456'
    })

    expect(resolveLockedRelayConfig({ ORCA_RELAY_LOCKED: '0' }, false)).toBeNull()
    expect(resolveLockedRelayConfig({ ORCA_RELAY_TOKEN: '   ' }, false)).toBeNull()
  })

  it('wires locked relay director URL into packaged cloud auth config', () => {
    const resolved = getOrcaCloudAuthConfig({}, true, false)
    expect(resolved.configured).toBe(true)
    if (resolved.configured) {
      expect(resolved.config.relayDirectorUrl).toBe(DEFAULT_FORK_RELAY_DIRECTOR_URL)
    }
  })

  it('bypasses cloud relay-token exchange when broker uses the locked session credentials', async () => {
    const fetchMock = vi.fn<typeof fetch>()
    const authConfig = getOrcaCloudAuthConfig({}, true, false)
    if (!authConfig.configured) {
      throw new Error('expected packaged cloud auth config')
    }

    const lockedOptions = {
      authConfig: authConfig.config,
      accessToken: DEFAULT_FORK_LOCKED_RELAY_SESSION,
      identity: {
        userId: DEFAULT_FORK_LOCKED_RELAY_SESSION,
        profileId: 'locked-relay',
        organizationId: ''
      },
      keypair: {
        publicKey: new Uint8Array(32),
        secretKey: new Uint8Array(32),
        publicKeyB64: 'test-key'
      },
      fetch: fetchMock
    }

    expect(isLockedRelayBrokerOptions(lockedOptions, {})).toBe(true)
    await expect(
      resolveInitialRelayAuthorization(lockedOptions, DEFAULT_FORK_LOCKED_RELAY_SESSION, {})
    ).resolves.toEqual({
      relayToken: DEFAULT_FORK_LOCKED_RELAY_SESSION,
      expiresAt: Number.MAX_SAFE_INTEGER
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
