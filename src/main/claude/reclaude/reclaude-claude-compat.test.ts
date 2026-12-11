import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const spawnProcessMock = vi.hoisted(() => vi.fn())
vi.mock('@orca/process-host', () => ({
  spawnProcess: spawnProcessMock
}))

import {
  ensureReclaudeDaemonForPtyCommand,
  ensureReclaudeDaemonRunning,
  ensureReclaudeDaemonRunningForCommandOverride,
  isReclaudeClaudeBinary,
  parseReclaudeCommandOverride,
  resolveEffectiveClaudeUserConfigDir,
  resolveLiveReclaudeProxyUrl,
  resolveReclaudeClaudeConfigDirAsync,
  resolveReclaudeDataDir,
  rewriteReclaudeClaudePrefixArgs,
  rewriteReclaudeGenerationArgs
} from './reclaude-claude-compat'
import { extractReclaudeFromShellCommand } from './reclaude-claude-args'
import { buildReclaudeDaemonEnv } from './reclaude-daemon'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'orca-reclaude-test-'))
  tempDirs.push(dir)
  return dir
}

async function startLoopbackServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Expected TCP address from loopback test server')
  }
  return {
    port: address.port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

function makeFakeDetachedChild(): EventEmitter & { unref: ReturnType<typeof vi.fn> } {
  return Object.assign(new EventEmitter(), { unref: vi.fn() })
}

afterEach(async () => {
  vi.unstubAllEnvs()
  spawnProcessMock.mockReset()
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('reclaude-claude-compat', () => {
  it('detects rec/reclaude binaries across platforms and honors ORCA_RECLAUDE=0', () => {
    expect(isReclaudeClaudeBinary('rec')).toBe(true)
    expect(isReclaudeClaudeBinary('reclaude')).toBe(true)
    expect(isReclaudeClaudeBinary('C:\\Tools\\reclaude\\rec.exe')).toBe(true)
    expect(isReclaudeClaudeBinary('/usr/local/bin/rec.cmd')).toBe(true)
    expect(isReclaudeClaudeBinary('claude')).toBe(false)
    expect(isReclaudeClaudeBinary('recx')).toBe(false)

    vi.stubEnv('ORCA_RECLAUDE', '0')
    expect(isReclaudeClaudeBinary('rec')).toBe(false)
  })

  it('parses PowerShell call operator, compound shell commands, leading env, UNC paths, and -- barriers', () => {
    expect(rewriteReclaudeClaudePrefixArgs('rec.exe', ['--org', '1001', '--verbose'])).toEqual([
      '--org',
      '1001',
      'cli',
      '--verbose'
    ])
    expect(
      rewriteReclaudeClaudePrefixArgs('rec', ['cli', '--org=2002', '--model', 'opus'])
    ).toEqual(['--org', '2002', 'cli', '--model', 'opus'])
    expect(rewriteReclaudeClaudePrefixArgs('claude', ['--org', '1001'])).toEqual(['--org', '1001'])

    const literal = { value: 'prompt text', literal: true as const }
    expect(
      rewriteReclaudeGenerationArgs('rec.exe', [
        '--org',
        '2318',
        '-p',
        '--',
        '--org',
        'not-an-org',
        literal
      ])
    ).toEqual(['--org', '2318', 'cli', '-p', '--', '--org', 'not-an-org', literal])

    expect(
      parseReclaudeCommandOverride('"\\\\server\\share\\rec.exe" --org 1001', 'win32')
    ).toEqual({
      isReclaude: true,
      program: '\\\\server\\share\\rec.exe',
      orgId: '1001'
    })
    expect(
      parseReclaudeCommandOverride(
        '& "C:\\Program Files\\Reclaude\\rec.exe" --org 2318 --verbose',
        'win32'
      )
    ).toEqual({
      isReclaude: true,
      program: 'C:\\Program Files\\Reclaude\\rec.exe',
      orgId: '2318'
    })
    expect(
      parseReclaudeCommandOverride('RECLAUDE_DATA_DIR=/tmp/rec rec --org 2318', 'linux')
    ).toEqual({
      isReclaude: true,
      program: 'rec',
      orgId: '2318',
      env: { RECLAUDE_DATA_DIR: '/tmp/rec' }
    })
    expect(
      extractReclaudeFromShellCommand(
        'cd /repo && sleep 0.5 && & "C:\\Tools\\rec.exe" --org 9',
        'win32'
      )
    ).toEqual({
      isReclaude: true,
      program: 'C:\\Tools\\rec.exe',
      orgId: '9'
    })
    expect(parseReclaudeCommandOverride('claude --verbose')).toEqual({ isReclaude: false })
  })

  it('resolves data dir per platform and strips session/self-proxy vars from daemon start env', () => {
    expect(
      resolveReclaudeDataDir(
        undefined,
        { userprofile: 'C:\\Users\\real', HOME: 'C:\\msys\\home\\other' },
        'win32'
      )
    ).toBe('C:\\Users\\real\\.rec')
    expect(
      resolveReclaudeDataDir(undefined, { USERPROFILE: '/ignored', HOME: '/home/dev' }, 'linux')
    ).toBe('/home/dev/.rec')
    expect(
      resolveReclaudeDataDir(
        undefined,
        { USERPROFILE: 'C:\\Users\\real', reclaude_data_dir: 'D:\\custom-rec' },
        'win32'
      )
    ).toBe('D:\\custom-rec')

    const clean = buildReclaudeDaemonEnv(
      {
        PATH: 'C:\\Tools',
        USERPROFILE: 'C:\\Users\\real',
        CLAUDE_CONFIG_DIR: 'C:\\Users\\real\\.rec\\claude\\accounts\\1\\config',
        CLAUDE_CODE_ENTRYPOINT: 'orca',
        ORCA_PANE_KEY: 'pane-1',
        NODE_EXTRA_CA_CERTS: 'C:\\Users\\real\\.rec\\ca.pem',
        Https_Proxy: '127.0.0.1:58531',
        HTTP_PROXY: 'http://127.0.0.1:7890'
      },
      'C:\\Users\\real\\.rec',
      new Set([58531, 58532]),
      'win32'
    )
    expect(clean).toEqual({
      PATH: 'C:\\Tools',
      USERPROFILE: 'C:\\Users\\real',
      HTTP_PROXY: 'http://127.0.0.1:7890'
    })
  })

  it('resolves active and org-specific config dirs from ~/.rec bindings', async () => {
    const home = await makeTempDir()
    const dataDir = path.join(home, '.rec')
    const acc1 = path.join(dataDir, 'claude', 'accounts', '1')
    const acc2 = path.join(dataDir, 'claude', 'accounts', '2')
    const wrongPlatform = path.join(dataDir, 'claude', 'accounts', '3')

    await Promise.all([
      mkdir(path.join(acc1, 'config'), { recursive: true }),
      mkdir(path.join(acc2, 'config'), { recursive: true }),
      mkdir(path.join(wrongPlatform, 'config'), { recursive: true })
    ])
    await writeFile(
      path.join(acc1, 'device.json'),
      JSON.stringify({ device_id: 1, org_id: 1001, platform: 'claude' })
    )
    await writeFile(
      path.join(acc2, 'device.json'),
      JSON.stringify({ device_id: 2, org_id: 2002, platform: 'claude' })
    )
    await writeFile(
      path.join(wrongPlatform, 'device.json'),
      JSON.stringify({ device_id: 3, org_id: 3003, platform: 'chatgpt' })
    )
    await writeFile(path.join(dataDir, 'claude', 'current'), '2\n')

    await expect(resolveReclaudeClaudeConfigDirAsync('rec', home, {})).resolves.toBe(
      path.join(acc2, 'config')
    )
    await expect(resolveReclaudeClaudeConfigDirAsync('rec --org 1001', home, {})).resolves.toBe(
      path.join(acc1, 'config')
    )
    await expect(resolveReclaudeClaudeConfigDirAsync('rec --org 3003', home, {})).resolves.toBe(
      undefined
    )
    await expect(resolveReclaudeClaudeConfigDirAsync('claude', home, {})).resolves.toBe(undefined)

    // Orca-injected managed profile CLAUDE_CONFIG_DIR must stay filtered out on System Default.
    expect(
      resolveEffectiveClaudeUserConfigDir(
        {
          CLAUDE_CONFIG_DIR: '/orca/managed-profile',
          ORCA_CLAUDE_INJECTED_CONFIG_DIR: '/orca/managed-profile'
        },
        {},
        home
      )
    ).toBeUndefined()
  })

  it('fast-paths live ports, single-flights detached starts with post-start verification, and preserves base env in PTY preflight', async () => {
    const home = await makeTempDir()
    const dataDir = path.join(home, '.rec')
    await mkdir(dataDir, { recursive: true })
    const recPath = path.join(home, 'rec.exe')

    await expect(ensureReclaudeDaemonRunning('claude', { userHome: home, env: {} })).resolves.toBe(
      'not-reclaude'
    )
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      ensureReclaudeDaemonRunning(recPath, { userHome: home, env: {}, signal: preAborted.signal })
    ).resolves.toBe('failed')
    expect(spawnProcessMock).not.toHaveBeenCalled()

    // Live loopback daemon port satisfies the fast path without spawning `rec service start`.
    const initial = await startLoopbackServer()
    try {
      await writeFile(
        path.join(dataDir, 'state.json'),
        JSON.stringify({ daemon: { running: true, port: initial.port } })
      )
      await expect(ensureReclaudeDaemonRunning(recPath, { userHome: home, env: {} })).resolves.toBe(
        'already-running'
      )
      expect(spawnProcessMock).not.toHaveBeenCalled()
    } finally {
      await initial.close()
    }

    // Once the recorded port is dead, concurrent callers share one detached start and aborting one caller
    // returns early without failing the sibling caller.
    const nextServer = await startLoopbackServer()
    try {
      const fakeChild = makeFakeDetachedChild()
      spawnProcessMock.mockImplementationOnce(() => fakeChild)
      const abortFirst = new AbortController()
      const first = ensureReclaudeDaemonRunningForCommandOverride(`"${recPath}" --org 2318`, {
        userHome: home,
        env: { PATH: process.env.PATH, ORCA_PANE_KEY: 'strip-me' },
        signal: abortFirst.signal
      })
      const second = ensureReclaudeDaemonRunning(recPath, {
        userHome: home,
        env: { PATH: process.env.PATH }
      })
      await vi.waitFor(() => expect(spawnProcessMock).toHaveBeenCalledTimes(1))
      expect(fakeChild.unref).toHaveBeenCalledTimes(1)
      const spawnedSpec = spawnProcessMock.mock.calls[0]?.[0]
      expect(spawnedSpec?.args).toEqual(['service', 'start'])
      expect(spawnedSpec?.detached).toBe(true)
      expect(spawnedSpec?.stdio).toBe('ignore')
      expect(spawnedSpec?.env?.ORCA_PANE_KEY).toBeUndefined()

      abortFirst.abort()
      await expect(first).resolves.toBe('failed')

      await writeFile(
        path.join(dataDir, 'state.json'),
        JSON.stringify({ daemon: { running: true, port: nextServer.port } })
      )
      fakeChild.emit('exit', 0, null)
      await expect(second).resolves.toBe('started')
      expect(spawnProcessMock).toHaveBeenCalledTimes(1)

      // PTY preflight merges sparse args.env over process.env (never drops PATH/system env).
      const ptyDataDir = await makeTempDir()
      const ptyChild = makeFakeDetachedChild()
      spawnProcessMock.mockImplementationOnce(() => {
        void writeFile(
          path.join(ptyDataDir, 'state.json'),
          JSON.stringify({ daemon: { running: true, port: nextServer.port } })
        ).then(() => ptyChild.emit('exit', 0, null))
        return ptyChild
      })
      await expect(
        ensureReclaudeDaemonForPtyCommand(
          `& "${recPath}" --org 2318`,
          {
            agentCmdOverrides: { claude: `"${recPath}"` },
            agentDefaultEnv: { claude: { RECLAUDE_DATA_DIR: ptyDataDir } }
          },
          { ORCA_CLAUDE_PROFILE_POINTER: '/tmp/pointer' }
        )
      ).resolves.toBe('started')
      const ptySpec = spawnProcessMock.mock.calls[1]?.[0]
      expect(ptySpec?.env?.RECLAUDE_DATA_DIR).toBe(ptyDataDir)
      expect(ptySpec?.env?.ORCA_CLAUDE_PROFILE_POINTER).toBeUndefined()
      expect(ptySpec?.env?.PATH ?? ptySpec?.env?.Path).toBeTruthy()

      // Redirects a dead loopback proxy port alongside ca.pem to the live daemon port,
      // while refusing to hijack a currently reachable local proxy (fail-closed).
      const caPath = path.join(dataDir, 'ca.pem')
      await writeFile(caPath, 'dummy-ca')
      await expect(
        resolveLiveReclaudeProxyUrl(`http://127.0.0.1:${initial.port}`, caPath)
      ).resolves.toBe(`http://127.0.0.1:${nextServer.port}`)

      const userProxy = await startLoopbackServer()
      try {
        await expect(
          resolveLiveReclaudeProxyUrl(`http://127.0.0.1:${userProxy.port}`, caPath)
        ).resolves.toBe(`http://127.0.0.1:${userProxy.port}`)
      } finally {
        await userProxy.close()
      }
      await expect(
        resolveLiveReclaudeProxyUrl(
          `http://127.0.0.1:${initial.port}`,
          path.join(dataDir, 'corp.pem')
        )
      ).resolves.toBe(`http://127.0.0.1:${initial.port}`)
      await expect(resolveLiveReclaudeProxyUrl('http://10.0.0.5:3128', caPath)).resolves.toBe(
        'http://10.0.0.5:3128'
      )
    } finally {
      await nextServer.close()
    }
  })
})
