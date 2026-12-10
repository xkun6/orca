import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  isReclaudeClaudeBinary,
  parseReclaudeCommandOverride,
  resolveReclaudeClaudeConfigDirAsync,
  rewriteReclaudeClaudePrefixArgs
} from './reclaude-claude-compat'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'orca-reclaude-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.unstubAllEnvs()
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

  it('rewrites prefix args with --org before cli while preserving Claude flags', () => {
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

    expect(parseReclaudeCommandOverride('"C:\\Tools\\rec.exe" --org 1001 --verbose')).toEqual({
      isReclaude: true,
      orgId: '1001'
    })
    expect(parseReclaudeCommandOverride('claude --verbose')).toEqual({ isReclaude: false })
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
  })
})
