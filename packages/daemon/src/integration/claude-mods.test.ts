import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CLAUDE_MOD_COMMIT, CLAUDE_MOD_ENV, ClaudeMods, supportedClaudeVersion } from './claude-mods.js'
import { claudeModPolicy } from './claude-mod-policy.js'

const roots: string[] = []
function temporary(): string {
  const root = mkdtempSync(join(tmpdir(), 'chorus-mods-'))
  roots.push(root)
  return root
}
afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture(version = '2.1.316') {
  const dataRoot = temporary()
  const probe = vi.fn(() => version)
  const mods = new ClaudeMods({ dataRoot, version: probe, policy: () => null })
  return { mods, dataRoot, probe }
}

describe('version floor', () => {
  it.each(['2.1.287', '2.1.316', '2.2.0', '3.0.0'])('accepts %s', (version) => {
    expect(supportedClaudeVersion(version)).toBe(true)
  })
  it.each([null, '', '2.1.286', '2.0.999', '1.9.999', 'invalid'])('rejects %s', (version) => {
    expect(supportedClaudeVersion(version)).toBe(false)
  })
})

describe('pinned mod preparation and pane environment', () => {
  it('does nothing before consent, including no version probe or asset writes', () => {
    const { mods, dataRoot, probe } = fixture()
    expect(mods.status('workspace', false, dataRoot).health).toBe('disabled')
    expect(mods.environment(false, dataRoot, { TEST: 'unchanged' })).toEqual({ TEST: 'unchanged' })
    expect(probe).not.toHaveBeenCalled()
    expect(existsSync(join(dataRoot, 'claude-mods'))).toBe(false)
  })

  it('prepares both exact pins offline and preserves other plugin paths without mutating process.env', () => {
    const { mods, dataRoot } = fixture()
    vi.stubEnv(CLAUDE_MOD_ENV, '/user/plugin')
    const before = { ...process.env }
    const env = mods.environment(true, dataRoot, { TEST: 'kept' })
    const paths = env[CLAUDE_MOD_ENV]!.split(delimiter)
    expect(paths[0]).toBe('/user/plugin')
    expect(paths.slice(1)).toEqual([
      join(dataRoot, 'claude-mods', CLAUDE_MOD_COMMIT, 'stack-viewer'),
      join(dataRoot, 'claude-mods', CLAUDE_MOD_COMMIT, 'prompt-cache-control')
    ])
    expect(env['TEST']).toBe('kept')
    expect(process.env).toEqual(before)
    expect(mods.status('workspace', true, dataRoot)).toMatchObject({
      enabled: true, health: 'ready', claudeVersion: '2.1.316',
      mods: [{ name: 'stack-viewer', version: '0.3.1' }, { name: 'prompt-cache-control', version: '0.1.0' }]
    })
  })

  it('honors a pane-specific plugin list while preferring the bundled same-name copy only in that pane', () => {
    const { mods, dataRoot } = fixture()
    const custom = join(dataRoot, 'custom')
    mkdirSync(join(custom, '.claude-plugin'), { recursive: true })
    const manifest = JSON.stringify({ name: 'stack-viewer', version: 'custom' })
    writeFileSync(join(custom, '.claude-plugin/plugin.json'), manifest)
    const env = mods.environment(true, dataRoot, { [CLAUDE_MOD_ENV]: `${custom}${delimiter}/unrelated` })
    expect(env[CLAUDE_MOD_ENV]!.split(delimiter)).not.toContain(custom)
    expect(env[CLAUDE_MOD_ENV]!.split(delimiter)[0]).toBe('/unrelated')
    expect(readFileSync(join(custom, '.claude-plugin/plugin.json'), 'utf8')).toBe(manifest)
  })

  it('strips inherited Chorus-owned paths from a nested non-opted workspace but keeps user paths', () => {
    const { mods, dataRoot } = fixture()
    const parent = mods.environment(true, dataRoot, { [CLAUDE_MOD_ENV]: '/user/plugin' })
    vi.stubEnv(CLAUDE_MOD_ENV, parent[CLAUDE_MOD_ENV]!)
    vi.stubEnv('LEAP_CHORUS_CLAUDE_MOD_DIRS', parent['LEAP_CHORUS_CLAUDE_MOD_DIRS']!)
    const child = mods.environment(false, dataRoot, {})
    expect(child[CLAUDE_MOD_ENV]).toBe('/user/plugin')
    expect(child['LEAP_CHORUS_CLAUDE_MOD_DIRS']).toBe('')
  })

  it.each(['2.1.286', 'invalid'])('fails open for unsupported Claude %s', (version) => {
    const { mods, dataRoot } = fixture(version)
    expect(mods.status('workspace', true, dataRoot).health).toBe('unavailable')
    expect(mods.environment(true, dataRoot, { [CLAUDE_MOD_ENV]: '/user/plugin' })[CLAUDE_MOD_ENV]).toBe('/user/plugin')
    expect(existsSync(join(dataRoot, 'claude-mods'))).toBe(false)
  })

  it('fails open for missing assets, blocked policies, and throwing probes', () => {
    const dataRoot = temporary()
    for (const mods of [
      new ClaudeMods({ dataRoot, assets: null, version: () => '2.1.316', policy: () => null }),
      new ClaudeMods({ dataRoot, version: () => '2.1.316', policy: () => 'Managed policy blocks mods' }),
      new ClaudeMods({ dataRoot, version: () => { throw new Error('probe failed') } })
    ]) {
      expect(mods.status('workspace', true, dataRoot).health).toBe('unavailable')
      expect(mods.environment(true, dataRoot, { TEST: 'kept' })).toEqual({ TEST: 'kept' })
    }
  })

  it('allows host-generated type files, but refuses altered upstream files without overwriting them', () => {
    const { mods, dataRoot } = fixture()
    expect(mods.status('workspace', true, dataRoot).health).toBe('ready')
    const directory = join(dataRoot, 'claude-mods', CLAUDE_MOD_COMMIT, 'stack-viewer')
    writeFileSync(join(directory, 'tsconfig.json'), '{}')
    expect(mods.status('workspace', true, dataRoot).health).toBe('ready')
    const file = join(directory, 'hooks/stack.ts')
    writeFileSync(file, 'custom edits')
    expect(mods.status('workspace', true, dataRoot).health).toBe('unavailable')
    expect(mods.environment(true, dataRoot, {})).not.toHaveProperty(CLAUDE_MOD_ENV)
    expect(readFileSync(file, 'utf8')).toBe('custom edits')
  })

  it('does not inject an unrepresentable data path containing the path-list delimiter', () => {
    const dataRoot = join(temporary(), `bad${delimiter}path`)
    mkdirSync(dataRoot)
    const mods = new ClaudeMods({ dataRoot, version: () => '2.1.316', policy: () => null })
    expect(mods.status('workspace', true, dataRoot).health).toBe('unavailable')
    expect(mods.environment(true, dataRoot, {})).not.toHaveProperty(CLAUDE_MOD_ENV)
  })

  it('the real version probe uses the supplied PATH and never loads pane plugins', () => {
    const dataRoot = temporary()
    const binary = join(dataRoot, 'claude')
    writeFileSync(binary, '#!/bin/sh\n[ -z "$CLAUDE_CODE_PLUGIN_DIRS" ] || exit 9\nprintf "2.1.316 (Claude Code)\\n"\n', { mode: 0o700 })
    const mods = new ClaudeMods({ dataRoot, policy: () => null })
    expect(mods.status('workspace', true, dataRoot, {
      PATH: dataRoot, [CLAUDE_MOD_ENV]: '/must-not-load'
    }).health).toBe('ready')
  })
})

describe('policy preflight', () => {
  function policyFixture() {
    const root = temporary()
    const project = join(root, 'project')
    const managed = join(root, 'managed')
    mkdirSync(join(project, '.claude'), { recursive: true })
    mkdirSync(managed)
    const env = { HOME: join(root, 'home'), CLAUDE_CONFIG_DIR: join(root, 'config') }
    return { root, project, managed, env }
  }

  it('respects user, ancestor project, and managed restrictions without returning their contents', () => {
    const { project, managed, env } = policyFixture()
    expect(claudeModPolicy(project, env, managed)).toBeNull()
    writeFileSync(join(managed, 'managed-settings.json'), JSON.stringify({
      secret: 'never-return-this',
      pluginConfigs: { 'cc-plugin-sec-default@builtin': { options: { disableSideloadFlags: true } } }
    }))
    const reason = claudeModPolicy(project, env, managed)
    expect(reason).toContain('disableSideloadFlags')
    expect(reason).not.toContain('never-return-this')
  })

  it('skips malformed settings and disabled inline copies without editing them', () => {
    const { project, managed, env } = policyFixture()
    const file = join(project, '.claude/settings.json')
    writeFileSync(file, 'broken')
    expect(claudeModPolicy(project, env, managed)).toContain('Cannot parse')
    const contents = JSON.stringify({ enabledPlugins: { 'stack-viewer@inline': false } })
    writeFileSync(file, contents)
    expect(claudeModPolicy(project, env, managed)).toContain('disabled')
    expect(readFileSync(file, 'utf8')).toBe(contents)
  })

  it('respects managed same-name locks and managed settings fragments', () => {
    const { project, managed, env } = policyFixture()
    mkdirSync(join(managed, 'managed-settings.d'))
    writeFileSync(join(managed, 'managed-settings.d/locked.json'), JSON.stringify({
      enabledPlugins: { 'stack-viewer@company': true }
    }))
    expect(claudeModPolicy(project, env, managed)).toContain('managed same-name')
  })
})
