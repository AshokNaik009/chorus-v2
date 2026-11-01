import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync
} from 'node:fs'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ClaudeModsStatus } from '@leap-chorus/protocol'
import { claudeModPolicy } from './claude-mod-policy.js'

export const CLAUDE_MOD_ENV = 'CLAUDE_CODE_PLUGIN_DIRS'
const OWNED_ENV = 'LEAP_CHORUS_CLAUDE_MOD_DIRS'
export const CLAUDE_MOD_COMMIT = 'd04b6a997e4e96bfe51fedb739b73344815b5927'
export const CLAUDE_MODS = [
  { name: 'stack-viewer', version: '0.3.1' },
  { name: 'prompt-cache-control', version: '0.1.0' }
] as const

interface BundleManifest {
  readonly commit: string
  readonly files: Record<string, string>
}

interface ClaudeModsOptions {
  readonly dataRoot: string
  readonly assets?: string | null
  readonly version?: (cwd: string, env: NodeJS.ProcessEnv) => string | null
  readonly policy?: (cwd: string, env: NodeJS.ProcessEnv) => string | null
}

function findAssets(): string | null {
  let directory = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 8; depth++) {
    const candidate = join(directory, 'assets', 'claude-mods')
    if (existsSync(join(candidate, 'manifest.json'))) return candidate
    if (dirname(directory) === directory) break
    directory = dirname(directory)
  }
  return null
}

export function supportedClaudeVersion(version: string | null): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(version ?? '')
  if (match === null) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 287)))
}

export class ClaudeMods {
  private readonly assets: string | null
  private readonly root: string
  private cachedVersion: { key: string; time: number; value: string | null } | null = null

  constructor(private readonly options: ClaudeModsOptions) {
    this.assets = options.assets === undefined ? findAssets() : options.assets
    this.root = resolve(options.dataRoot, 'claude-mods', CLAUDE_MOD_COMMIT)
  }

  private version(cwd: string, env: NodeJS.ProcessEnv): string | null {
    if (this.options.version !== undefined) return this.options.version(cwd, env)
    const key = `${cwd}\0${env['PATH'] ?? ''}\0${env['HOME'] ?? ''}`
    if (this.cachedVersion?.key === key && Date.now() - this.cachedVersion.time < 30_000) {
      return this.cachedVersion.value
    }
    const probe = { ...env }
    delete probe[CLAUDE_MOD_ENV]
    const result = spawnSync('claude', ['--version'], {
      cwd, env: probe, encoding: 'utf8', timeout: 1500, maxBuffer: 4096, windowsHide: true
    })
    const value = result.status === 0 ? /\b(\d+\.\d+\.\d+)\b/u.exec(result.stdout ?? '')?.[1] ?? null : null
    this.cachedVersion = { key, time: Date.now(), value }
    return value
  }

  private manifest(): BundleManifest {
    if (this.assets === null) throw new Error('Bundled Claude mod assets are missing.')
    const manifest = JSON.parse(readFileSync(join(this.assets, 'manifest.json'), 'utf8')) as BundleManifest
    if (manifest.commit !== CLAUDE_MOD_COMMIT || typeof manifest.files !== 'object') {
      throw new Error('Bundled Claude mod pin is invalid.')
    }
    for (const mod of CLAUDE_MODS) {
      const helper = mod.name === 'stack-viewer' ? 'stack' : 'cache'
      for (const file of ['.claude-plugin/plugin.json', 'hooks/hooks.json', `hooks/${mod.name}.tsx`, `hooks/${helper}.ts`]) {
        if (typeof manifest.files[`${mod.name}/${file}`] !== 'string') throw new Error('Incomplete Claude mod bundle.')
      }
    }
    return manifest
  }

  private verify(directory: string, manifest: BundleManifest): void {
    for (const [file, hash] of Object.entries(manifest.files)) {
      if (isAbsolute(file) || file.split('/').some((part) => part === '..' || part === '')) {
        throw new Error('Invalid bundled Claude mod path.')
      }
      const path = join(directory, file)
      if (!lstatSync(path).isFile() || createHash('sha256').update(readFileSync(path)).digest('hex') !== hash) {
        throw new Error('Claude mod integrity check failed; existing files were not overwritten.')
      }
    }
  }

  private prepare(): string[] {
    const manifest = this.manifest()
    this.verify(this.assets!, manifest)
    if (!existsSync(this.root)) {
      mkdirSync(dirname(this.root), { recursive: true, mode: 0o700 })
      const temporary = mkdtempSync(join(dirname(this.root), '.prepare-'))
      try {
        for (const file of Object.keys(manifest.files)) {
          const target = join(temporary, file)
          mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
          writeFileSync(target, readFileSync(join(this.assets!, file)), { mode: 0o600 })
        }
        renameSync(temporary, this.root)
      } finally {
        if (existsSync(temporary)) rmSync(temporary, { recursive: true, force: true })
      }
    }
    this.verify(this.root, manifest)
    return CLAUDE_MODS.map((mod) => join(this.root, mod.name))
  }

  status(workspaceId: string, enabled: boolean, cwd: string, env = process.env): ClaudeModsStatus {
    const base = { workspaceId, enabled, mods: CLAUDE_MODS }
    if (!enabled) return { ...base, health: 'disabled', claudeVersion: null, detail: 'Off for this workspace.' }
    let version: string | null = null
    try {
      version = this.version(cwd, env)
    } catch {
    }
    if (!supportedClaudeVersion(version)) {
      return {
        ...base, health: 'unavailable', claudeVersion: version,
        detail: 'Mods skipped: Claude Code 2.1.287+ must be on the pane PATH. No automatic upgrades.'
      }
    }
    try {
      if (this.root.includes(delimiter)) throw new Error('Unrepresentable plugin path')
      const policy = (this.options.policy ?? claudeModPolicy)(cwd, env)
      if (policy !== null) return { ...base, health: 'unavailable', claudeVersion: version, detail: policy }
      this.prepare()
      return {
        ...base, health: 'ready', claudeVersion: version,
        detail: 'Ready for new panes; restart existing shells. Claude trust/policy still applies.'
      }
    } catch {
      return {
        ...base, health: 'unavailable', claudeVersion: version,
        detail: 'Mod files could not be prepared or verified. Originals were not overwritten; normal Claude is unchanged.'
      }
    }
  }

  environment(enabled: boolean, cwd: string, overrides: Record<string, string>): Record<string, string> {
    const env = { ...process.env, ...overrides }
    const owned = new Set((env[OWNED_ENV] ?? '').split(delimiter).filter(Boolean))
    const original = env[CLAUDE_MOD_ENV]
    let paths = (original ?? '').split(delimiter).filter((path) => path !== '' && !owned.has(path))
    const result = { ...overrides }
    if (env[OWNED_ENV] !== undefined) result[OWNED_ENV] = ''
    if (this.status('', enabled, cwd, { ...env, [CLAUDE_MOD_ENV]: paths.join(delimiter) }).health === 'ready') {
      try {
        const bundled = CLAUDE_MODS.map((mod) => join(this.root, mod.name))
        if (bundled.some((path) => path.includes(delimiter))) throw new Error('Unrepresentable plugin path')
        paths = paths.filter((path) => {
          try {
            const manifest = JSON.parse(readFileSync(join(path, '.claude-plugin/plugin.json'), 'utf8')) as { name?: string }
            return !CLAUDE_MODS.some((mod) => mod.name === manifest.name)
          } catch {
            return true
          }
        })
        paths.push(...bundled)
        result[OWNED_ENV] = bundled.join(delimiter)
      } catch {
      }
    }
    if (original !== undefined || paths.length > 0) result[CLAUDE_MOD_ENV] = [...new Set(paths)].join(delimiter)
    return result
  }
}
