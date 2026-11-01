import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const MOD_NAMES = ['stack-viewer', 'prompt-cache-control']

export function claudeModPolicy(cwd: string, env: NodeJS.ProcessEnv, managedRoot?: string): string | null {
  const home = env['HOME'] ?? homedir()
  const config = env['CLAUDE_CONFIG_DIR'] ?? join(home, '.claude')
  const managed = managedRoot ?? (process.platform === 'darwin'
    ? '/Library/Application Support/ClaudeCode'
    : '/etc/claude-code')
  const files = new Map<string, boolean>([
    [join(config, 'settings.json'), false],
    [join(config, 'managed-settings.json'), true],
    [join(managed, 'managed-settings.json'), true]
  ])
  const fragments = join(managed, 'managed-settings.d')
  if (existsSync(fragments)) {
    try {
      for (const file of readdirSync(fragments)) {
        if (file.endsWith('.json')) files.set(join(fragments, file), true)
      }
    } catch {
      return 'Cannot read managed Claude settings; mods were skipped.'
    }
  }
  for (let directory = cwd; ; directory = dirname(directory)) {
    files.set(join(directory, '.claude', 'settings.json'), false)
    files.set(join(directory, '.claude', 'settings.local.json'), false)
    if (dirname(directory) === directory) break
  }
  for (const [path, isManaged] of files) {
    if (!existsSync(path)) continue
    let settings: Record<string, unknown>
    try {
      settings = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
      if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) throw new Error()
    } catch {
      return 'Cannot parse Claude settings; mods were skipped. Check Claude settings before retrying.'
    }
    const configs = settings['pluginConfigs'] as Record<string, { options?: Record<string, unknown> }> | undefined
    const security = configs?.['cc-plugin-sec-default@builtin']?.options ?? {}
    for (const key of ['disableSideloadFlags', 'disableAllHooks', 'allowManagedHooksOnly', 'allowManagedModsOnly']) {
      if (settings[key] === true || security[key] === true) {
        return `Claude policy ${key} blocks the bundled mods. Policy was not changed.`
      }
    }
    const enabled = settings['enabledPlugins']
    if (enabled !== null && typeof enabled === 'object') {
      for (const [id, value] of Object.entries(enabled)) {
        if (MOD_NAMES.some((name) => id === `${name}@inline`) && value === false) {
          return 'A bundled mod is disabled in Claude settings. Settings were not changed.'
        }
        if (isManaged && MOD_NAMES.some((name) => id.startsWith(`${name}@`))) {
          return 'A managed same-name Claude plugin takes precedence. Policy was not changed.'
        }
      }
    }
  }
  return null
}
