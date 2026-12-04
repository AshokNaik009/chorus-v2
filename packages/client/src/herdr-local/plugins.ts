/**
 * herdr's `plugin` commands that are not one socket request, ported from herdr's
 * `src/cli/plugin.rs`: `list` (with its offline registry fallback), `link` offline,
 * `action invoke` and `pane open` (herdr's rows, with our older verbs as a fallback for
 * the words only they take), `install`, `update`, `uninstall` and `config-dir`.
 *
 * Install and update run our installer (`plugins/install.ts`), which already follows
 * herdr's flow; what changes here is herdr's argv, prompts and messages.
 */
import { isAbsolute } from 'node:path'
import {
  herdrPluginInfo,
  linkPlugin,
  parsePluginSource,
  PluginInstaller,
  PluginInstallError,
  PluginManifestError,
  PluginRegistryError,
  PluginStore,
  RequestError,
  sourceLabel
} from '@leap-chorus/daemon'
import type { InstalledPluginInfo } from '@leap-chorus/protocol'
import { buildHerdrRequest, findHerdrCommand, UsageError, type HerdrCliContext } from '../herdr-cli.js'
import { confirmPrompt, pluginCommand, renderPreview } from '../plugin-cli.js'
import { err, out, pluginRoot, printResponse, request, type Envelope } from './common.js'

const INSTALL_USAGE = 'usage: herdr plugin install [--ref REF] [--yes|-y] <owner>/<repo>[/subdir...]'
const UPDATE_COMMAND_HINT = 'plugin update requires --yes when stdin is not interactive'

/** herdr's `--flag=value` for the value flags named. */
function expandEquals(args: readonly string[], valueFlags: readonly string[]): string[] {
  return args.flatMap((arg) => {
    const eq = arg.indexOf('=')
    if (eq > 0 && valueFlags.includes(arg.slice(0, eq))) return [arg.slice(0, eq), arg.slice(eq + 1)]
    return [arg]
  })
}

/** A plugin-store or install failure, printed as our plugin commands print them. */
function reportPluginError(error: unknown): number {
  if (error instanceof PluginInstallError || error instanceof PluginManifestError || error instanceof PluginRegistryError) {
    err(`${error.code}: ${error.message}\n`)
    return 1
  }
  throw error
}

// ---- list ----------------------------------------------------------------------------

/** herdr's `source_display`. */
function sourceDisplay(plugin: Record<string, unknown>): string {
  const source = (plugin['source'] ?? {}) as Record<string, unknown>
  if (source['kind'] === 'github') {
    const subdir = typeof source['subdir'] === 'string' ? `/${source['subdir']}` : ''
    const reference = (source['requested_ref'] ?? source['resolved_commit'] ?? 'unknown') as string
    return `github:${String(source['owner'] ?? 'unknown')}/${String(source['repo'] ?? 'unknown')}${subdir}@${reference}`
  }
  return `local:${String(plugin['plugin_root'])}`
}

/** herdr's `offline_plugin_list_response`: the registry, in the server's shape. */
function offlineList(store: PluginStore, pluginId: string | undefined): Envelope {
  const plugins = store
    .list()
    .filter((plugin) => pluginId === undefined || plugin.id === pluginId)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(herdrPluginInfo)
  return { id: 'cli:plugin', result: { type: 'plugin_list', plugins } }
}

/**
 * `plugin list [--plugin ID] [--json]`. A bare id (`plugin list my-plugin`) is our older
 * verb's form and goes to it.
 */
export async function pluginList(args: readonly string[], context: HerdrCliContext): Promise<number | null> {
  let pluginId: string | undefined
  let json = false
  const words = expandEquals(args, ['--plugin'])
  for (let i = 0; i < words.length; i++) {
    const arg = words[i] as string
    if (arg === '--json') json = true
    else if (arg === '--plugin') {
      pluginId = words[++i]
      if (pluginId === undefined) {
        err('--plugin requires a value\n')
        return 2
      }
    } else if (!arg.startsWith('-')) return null
    else {
      err(`unknown option: ${arg}\n`)
      return 2
    }
  }
  const store = new PluginStore(pluginRoot(context))
  let { response, down } = await request(context, 'cli:plugin', 'plugin.list', pluginId === undefined ? {} : { plugin_id: pluginId })
  if (down) {
    try {
      response = offlineList(store, pluginId)
    } catch (error) {
      return reportPluginError(error)
    }
  }
  if (json || response.error !== undefined) return printResponse(response)
  const plugins = (response.result?.['plugins'] ?? []) as Record<string, unknown>[]
  if (plugins.length === 0) {
    out('No plugins installed.\n')
    return 0
  }
  out(`${plugins.length} plugin${plugins.length === 1 ? '' : 's'} installed:\n`)
  for (const plugin of plugins) {
    const warnings = Array.isArray(plugin['warnings']) ? (plugin['warnings'] as string[]) : []
    const warning = warnings.length === 0 ? '' : `; ${warnings.length} warning(s)`
    out(`- ${String(plugin['plugin_id'])} (${String(plugin['name'])}) ${plugin['enabled'] === true ? 'enabled' : 'disabled'} [${sourceDisplay(plugin)}${warning}]\n`)
    out(`  config: ${store.configDirFor(String(plugin['plugin_id']))}\n`)
    for (const text of warnings) out(`  warning: ${text}\n`)
  }
  return 0
}

/** `plugin link`, and herdr's `offline_plugin_link_response` when no server answers. */
export async function pluginLink(args: readonly string[], context: HerdrCliContext): Promise<number> {
  const command = findHerdrCommand(['plugin', 'link'])
  if (command === null) throw new Error('plugin link row is missing')
  let built
  try {
    built = buildHerdrRequest(command, args, context.env)
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    err(`${error.message}\n`)
    return 2
  }
  const { response, down } = await request(context, built.id, built.method, built.params)
  if (!down) return printResponse(response)
  try {
    return printResponse({ id: built.id, result: linkPlugin(new PluginStore(pluginRoot(context)), built.params) })
  } catch (error) {
    if (error instanceof RequestError) return printResponse({ id: built.id, error: { code: error.code, message: error.message } })
    return reportPluginError(error)
  }
}

// ---- action invoke / pane open -------------------------------------------------------

/**
 * `plugin action invoke <action_id> [--plugin ID]`: herdr's, which starts the action and
 * prints its log record. `--cwd` is only our older verb's (which waits for the action and
 * prints its output), so a line with it goes there.
 */
export async function pluginActionInvoke(args: readonly string[], context: HerdrCliContext): Promise<number | null> {
  const words = expandEquals(args, ['--plugin', '--cwd'])
  if (words.includes('--cwd')) return null
  let pluginId: string | undefined
  const positionals: string[] = []
  for (let i = 0; i < words.length; i++) {
    const arg = words[i] as string
    if (arg === '--plugin') {
      pluginId = words[++i]
      if (pluginId === undefined) {
        err('--plugin requires a value\n')
        return 2
      }
    } else if (arg.startsWith('-')) {
      err(`unknown option: ${arg}\n`)
      return 2
    } else positionals.push(arg)
  }
  if (positionals.length !== 1) {
    err(positionals.length === 0 ? 'missing <action_id>\n' : `unexpected argument: ${positionals[1]}\n`)
    return 2
  }
  const { response } = await request(context, 'cli:plugin', 'plugin.action.invoke', {
    action_id: positionals[0],
    ...(pluginId === undefined ? {} : { plugin_id: pluginId }),
    context: { invocation_source: 'cli' }
  })
  return printResponse(response)
}

const PLACEMENTS: Readonly<Record<string, string>> = { overlay: 'overlay', popup: 'popup', split: 'split', tab: 'tab', zoomed: 'zoomed', fullscreen: 'zoomed' }

/**
 * `plugin pane open --plugin ID --entrypoint ID …`: herdr's. Our older verb lets the
 * entrypoint default and prints only the new pane's id; a line without `--entrypoint`
 * is that verb's.
 */
export async function pluginPaneOpen(args: readonly string[], context: HerdrCliContext): Promise<number | null> {
  const values = ['--plugin', '--entrypoint', '--placement', '--width', '--height', '--workspace', '--target-pane', '--direction', '--cwd', '--env']
  const words = expandEquals(args, values)
  if (!words.includes('--entrypoint')) return null
  const params: Record<string, unknown> = {}
  const env: Record<string, string> = {}
  let focus = true
  for (let i = 0; i < words.length; i++) {
    const arg = words[i] as string
    if (arg === '--focus') {
      focus = true
      continue
    }
    if (arg === '--no-focus') {
      focus = false
      continue
    }
    if (!values.includes(arg)) {
      err(arg.startsWith('-') ? `unknown option: ${arg}\n` : `unexpected argument: ${arg}\n`)
      return 2
    }
    const value = words[++i]
    if (value === undefined) {
      err(`${arg} requires a value\n`)
      return 2
    }
    switch (arg) {
      case '--placement': {
        const placement = PLACEMENTS[value]
        if (placement === undefined) {
          err(`invalid pane placement: ${value}\n`)
          return 2
        }
        params['placement'] = placement
        break
      }
      case '--direction':
        if (value !== 'right' && value !== 'down') {
          err(`invalid split direction: ${value}\n`)
          return 2
        }
        params['direction'] = value
        break
      case '--env': {
        const eq = value.indexOf('=')
        if (eq === -1) {
          err('env must use KEY=VALUE\n')
          return 2
        }
        if (eq === 0) {
          err('env key must not be empty\n')
          return 2
        }
        env[value.slice(0, eq)] = value.slice(eq + 1)
        break
      }
      default: {
        const key = { '--plugin': 'plugin_id', '--entrypoint': 'entrypoint', '--width': 'width', '--height': 'height', '--workspace': 'workspace_id', '--target-pane': 'target_pane_id', '--cwd': 'cwd' }[arg] as string
        params[key] = key === 'width' || key === 'height' ? (/^\d+$/u.test(value) ? Number(value) : value) : value
      }
    }
  }
  if (params['plugin_id'] === undefined) {
    err('missing required --plugin\n')
    return 2
  }
  const ordered = {
    plugin_id: params['plugin_id'],
    entrypoint: params['entrypoint'],
    ...Object.fromEntries(['placement', 'width', 'height', 'workspace_id', 'target_pane_id', 'direction', 'cwd'].filter((key) => params[key] !== undefined).map((key) => [key, params[key]])),
    focus,
    ...(Object.keys(env).length === 0 ? {} : { env })
  }
  const { response } = await request(context, 'cli:plugin', 'plugin.pane.open', ordered)
  return printResponse(response)
}

// ---- install / update / uninstall / config-dir --------------------------------------

export async function pluginInstall(args: readonly string[], context: HerdrCliContext): Promise<number> {
  let source: string | undefined
  let ref: string | undefined
  let yes = false
  const words = expandEquals(args, ['--ref'])
  for (let i = 0; i < words.length; i++) {
    const arg = words[i] as string
    if (arg === '--ref') {
      ref = words[++i]
      if (ref === undefined) {
        err('missing value for --ref\n')
        return 2
      }
    } else if (arg === '--yes' || arg === '-y') yes = true
    else if (arg.startsWith('-') || source !== undefined) {
      err(`unknown option: ${arg}\n`)
      return 2
    } else source = arg
  }
  if (source === undefined) {
    err(`${INSTALL_USAGE}\n`)
    return 2
  }
  if (!yes && process.stdin.isTTY !== true) {
    err('remote plugin install requires --yes when stdin is not interactive\n')
    return 2
  }
  return await pluginCommand({
    verb: 'install',
    rest: [source, ...(ref === undefined ? [] : ['--ref', ref]), ...(yes ? ['--yes'] : [])],
    dataRoot: pluginRoot(context)
  })
}

/** A plugin GitHub manages for us: installed from `owner/repo`, not linked or from a path. */
function isGithubManaged(plugin: InstalledPluginInfo): boolean {
  return !plugin.linked && !isAbsolute(plugin.pin.source) && !plugin.pin.source.startsWith('.')
}

/** herdr's `plugin_matches_github_source`: owner and repo ignore case, the subdir does not. */
function matchesSource(plugin: InstalledPluginInfo, raw: string): boolean {
  if (!isGithubManaged(plugin)) return false
  try {
    const wanted = parsePluginSource(raw)
    const have = parsePluginSource(plugin.pin.source)
    if (wanted.kind !== 'github' || have.kind !== 'github') return false
    return wanted.owner.toLowerCase() === have.owner.toLowerCase() && wanted.repo.toLowerCase() === have.repo.toLowerCase() && wanted.subdir.join('/') === have.subdir.join('/')
  } catch {
    return false
  }
}

export async function pluginUpdate(args: readonly string[], context: HerdrCliContext): Promise<number> {
  const targets: string[] = []
  let yes = false
  for (const arg of args) {
    if (arg === '--yes' || arg === '-y') yes = true
    else if (arg.startsWith('-')) {
      err(`unknown option: ${arg}\n`)
      return 2
    } else targets.push(arg)
  }
  const store = new PluginStore(pluginRoot(context))
  let installed: InstalledPluginInfo[]
  try {
    installed = store.list()
  } catch (error) {
    return reportPluginError(error)
  }
  let plugins: InstalledPluginInfo[]
  if (targets.length === 0) plugins = installed.filter(isGithubManaged)
  else {
    plugins = []
    for (const target of targets) {
      if (target.includes('/')) {
        try {
          parsePluginSource(target)
        } catch (error) {
          err(`${error instanceof Error ? error.message : String(error)}\n`)
          return 2
        }
      }
      const plugin = target.includes('/') ? installed.find((entry) => matchesSource(entry, target)) : installed.find((entry) => entry.id === target)
      if (plugin === undefined) {
        err(`plugin not installed: ${target}\n`)
        return 1
      }
      if (!isGithubManaged(plugin)) {
        err(`plugin is locally linked and cannot be updated: ${target}\n`)
        return 1
      }
      if (!plugins.some((entry) => entry.id === plugin.id)) plugins.push(plugin)
    }
  }
  if (plugins.length === 0) {
    out('No GitHub-managed plugins installed.\n')
    return 0
  }
  if (!yes && process.stdin.isTTY !== true) {
    err(`${UPDATE_COMMAND_HINT}\n`)
    return 2
  }

  const installer = new PluginInstaller(store)
  let exitCode = 0
  for (const plugin of plugins) {
    let upToDate = false
    try {
      const source = parsePluginSource(plugin.pin.source)
      const outcome = await installer.install({
        source,
        ...(plugin.pin.ref === null ? {} : { ref: plugin.pin.ref }),
        update: true,
        onProgress: (line) => err(`${line}\n`),
        confirm: async (preview) => {
          if (preview.manifest.id !== plugin.id) {
            throw new PluginInstallError('plugin_update_failed', `update source now contains plugin ${preview.manifest.id}, expected ${plugin.id}`)
          }
          if (preview.commit === plugin.pin.commit) {
            upToDate = true
            return false
          }
          out(renderPreview(preview))
          return yes ? true : await confirmPrompt('Update this plugin?')
        }
      })
      if (upToDate) {
        out(`${plugin.id} is already up to date.\n`)
        continue
      }
      if (outcome.status === 'cancelled' || outcome.plugin === null) {
        err('plugin update cancelled\n')
        continue
      }
      // herdr keeps an update's enabled state; our installer writes a fresh record.
      if (!plugin.enabled) store.setEnabled(plugin.id, false)
      out(`Updated ${plugin.id} from ${sourceLabel(source)}.\nConfig: ${store.configDirFor(plugin.id)}\n`)
    } catch (error) {
      err(`error updating ${plugin.id}: ${error instanceof Error ? error.message : String(error)}\n`)
      exitCode = 1
    }
  }
  return exitCode
}

export async function pluginUninstall(args: readonly string[], context: HerdrCliContext): Promise<number> {
  const usage = 'usage: herdr plugin uninstall <plugin_id|owner/repo[/subdir...]>\n'
  if (args.length !== 1) {
    err(usage)
    return 2
  }
  const target = args[0] as string
  const store = new PluginStore(pluginRoot(context))
  let pluginId = target
  if (target.includes('/')) {
    let plugin: InstalledPluginInfo | undefined
    try {
      plugin = store.list().find((entry) => matchesSource(entry, target))
    } catch (error) {
      return reportPluginError(error)
    }
    if (plugin === undefined) {
      let label = target
      try {
        label = sourceLabel(parsePluginSource(target))
      } catch {
        // Not a source after all: name it as typed.
      }
      err(`plugin not installed: ${label}\n`)
      return 1
    }
    pluginId = plugin.id
  }
  const { response, down } = await request(context, 'cli:plugin', 'plugin.unlink', { plugin_id: pluginId })
  if (!down) {
    if (response.error !== undefined) return printResponse(response)
    if (response.result?.['removed'] === false) {
      err(`plugin not installed: ${target}\n`)
      return 1
    }
  } else {
    let removed: boolean
    try {
      removed = store.forget(pluginId)
    } catch (error) {
      return reportPluginError(error)
    }
    if (!removed) {
      err(`plugin not installed: ${target}\n`)
      return 1
    }
  }
  out(`Uninstalled ${pluginId}.\n`)
  return 0
}

export async function pluginConfigDir(args: readonly string[], context: HerdrCliContext): Promise<number | null> {
  // No id: the older verb (and the `$HERDR_BIN_PATH` shim) default it from `$HERDR_PLUGIN_ID`.
  if (args.length === 0) return null
  if (args.length !== 1) {
    err('usage: herdr plugin config-dir <plugin_id>\n')
    return 2
  }
  const id = args[0] as string
  const store = new PluginStore(pluginRoot(context))
  store.ensureUserDirs(id)
  out(`${store.configDirFor(id)}\n`)
  return 0
}

