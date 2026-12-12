/**
 * herdr's `plugin.*` on its socket.
 *
 * Ported from herdr's `src/app/api/plugins/{mod,runtime,panes,context,env}.rs` over our
 * plugin store (`plugins/registry.ts`). Results are herdr's: `plugin_linked`,
 * `plugin_list`, `plugin_unlinked`, `plugin_enabled` / `plugin_disabled`,
 * `plugin_action_list`, `plugin_action_invoked` (the started command's log record),
 * `plugin_log_list`, `plugin_pane_opened` / `_focused` / `_closed`; plugins are herdr's
 * `InstalledPluginInfo`.
 *
 * Gaps, named (plugins v1 is phase 20):
 * - Our manifest reader does not run `[[events]]`, `[[startup]]` or `[[link_handlers]]`
 *   and drops a pane's `width`/`height` and an action's `contexts`; a plugin's
 *   `ignored` keys are reported as `warnings`, so a caller sees what will not run.
 * - `overlay` opens as a zoomed split that restores the covered pane's focus and zoom
 *   when it closes; `popup` opens herdr's floating popup and answers `ok`, as herdr's.
 * - `build` steps are not kept in the registry, so `build` is omitted.
 */
import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { HERDR_COMPAT_VERSION, type InstalledPluginInfo, type PluginEntrypointInfo, type PluginPlatform } from '@leap-chorus/protocol'
import { parseToml } from '@leap-chorus/config-loader'
import { currentPluginPlatform, effectivePlatforms, loadPluginManifest, PluginManifestError } from '../plugins/manifest.js'
import { hashDirectory, PluginRegistryError, type PluginRecord, type PluginStore } from '../plugins/registry.js'
import { PluginBusyError } from '../plugins/run.js'
import * as model from '../rpc/session-model.js'
import { RequestError } from '../rpc/params.js'
import { publicTabId, resolvePaneId, resolveWorkspaceId } from './ids.js'
import type { HerdrContext } from './methods.js'
import { panesOf, Snapshot } from './shapes.js'

type Params = Record<string, unknown>
type Result = { type: string } & Record<string, unknown>

const fail = (code: string, message: string): RequestError => new RequestError(code, message)

// ---- ids ----------------------------------------------------------------------------

const PLUGIN_ID_MAX = 120
const LOCAL_ID_MAX = 120

/** herdr's `normalize_plugin_id`: ASCII letters, digits, `:` `.` `_` `-`, at most 120. */
function normalizePluginId(value: string): string | null {
  const trimmed = value.trim()
  return trimmed.length > 0 && [...trimmed].length <= PLUGIN_ID_MAX && /^[A-Za-z0-9:._-]+$/u.test(trimmed) ? trimmed : null
}
/** herdr's `normalize_action_id`: as a plugin id, without `.`. */
function normalizeLocalId(value: string): string | null {
  const trimmed = value.trim()
  return trimmed.length > 0 && [...trimmed].length <= LOCAL_ID_MAX && /^[A-Za-z0-9:_-]+$/u.test(trimmed) ? trimmed : null
}
function invalidPluginId(): RequestError {
  return fail('invalid_plugin_id', 'plugin id must be non-empty, <= 120 characters, and contain only ASCII letters, digits, colon, dot, underscore, or hyphen')
}
function str(params: Params, key: string): string {
  const value = params[key]
  if (typeof value !== 'string') throw fail('invalid_request', `missing field \`${key}\``)
  return value
}
function optStr(params: Params, key: string): string | undefined {
  const value = params[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw fail('invalid_request', `\`${key}\` must be a string`)
  return value
}
function optBool(params: Params, key: string): boolean | undefined {
  const value = params[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw fail('invalid_request', `\`${key}\` must be a boolean`)
  return value
}
function optPluginId(params: Params): string | null {
  const raw = optStr(params, 'plugin_id')
  if (raw === undefined) return null
  const id = normalizePluginId(raw)
  if (id === null) throw invalidPluginId()
  return id
}

// ---- the registry, as herdr shows it --------------------------------------------------

function store(context: HerdrContext) {
  return context.plugins().plugins
}

function listPlugins(context: HerdrContext): InstalledPluginInfo[] {
  try {
    return store(context).list()
  } catch (error) {
    throw fail('plugin_registry_load_failed', error instanceof Error ? error.message : String(error))
  }
}

function platformsField(platforms: readonly PluginPlatform[]): { platforms?: readonly PluginPlatform[] } {
  return platforms.length === 0 ? {} : { platforms }
}

/** The manifest placement: what it declared, which is what herdr reports. */
function declaredPlacement(entry: PluginEntrypointInfo): string {
  return entry.placementFallbackFrom ?? entry.placement
}

/** herdr's `PluginSourceInfo`, from our pin. */
function sourceInfo(plugin: InstalledPluginInfo): Record<string, unknown> {
  if (plugin.linked || isAbsolute(plugin.pin.source)) return { kind: 'local' }
  const [owner, repo, ...subdir] = plugin.pin.source.split('/')
  return {
    kind: 'github',
    ...(owner === undefined ? {} : { owner }),
    ...(repo === undefined ? {} : { repo }),
    ...(subdir.length === 0 ? {} : { subdir: subdir.join('/') }),
    ...(plugin.pin.ref === null ? {} : { requested_ref: plugin.pin.ref }),
    resolved_commit: plugin.pin.commit,
    managed_path: plugin.root,
    installed_unix_ms: plugin.installedAt
  }
}

/** herdr's `InstalledPluginInfo`. */
export function herdrPluginInfo(plugin: InstalledPluginInfo): Record<string, unknown> {
  const panes = plugin.entrypoints.filter((entry) => entry.kind === 'pane')
  const actions = plugin.entrypoints.filter((entry) => entry.kind === 'action')
  const warnings = [
    ...(plugin.missing ? [`manifest unavailable: ${plugin.root} is gone`] : []),
    // `min_herdr_version` is checked by `plugin.link` and reported above, so not a warning.
    ...plugin.ignored.filter((key) => key !== 'min_herdr_version').map((key) => `not honoured by this host: ${key}`)
  ]
  return {
    plugin_id: plugin.id,
    name: plugin.name,
    version: plugin.version,
    min_herdr_version: plugin.minHerdrVersion ?? '',
    ...(plugin.description === null ? {} : { description: plugin.description }),
    manifest_path: plugin.manifestPath,
    plugin_root: plugin.root,
    enabled: plugin.enabled,
    ...platformsField(plugin.platforms),
    ...(actions.length === 0 ? {} : {
      actions: actions.map((entry) => ({
        id: entry.id,
        title: entry.title,
        ...(entry.description === null ? {} : { description: entry.description }),
        ...platformsField(entry.platforms),
        command: entry.command
      }))
    }),
    ...(panes.length === 0 ? {} : {
      panes: panes.map((entry) => ({
        id: entry.id,
        title: entry.title,
        ...(entry.description === null ? {} : { description: entry.description }),
        ...platformsField(entry.platforms),
        placement: declaredPlacement(entry),
        command: entry.command
      }))
    }),
    source: sourceInfo(plugin),
    ...(warnings.length === 0 ? {} : { warnings })
  }
}

/** herdr's `PluginActionInfo`. */
function actionInfo(plugin: InstalledPluginInfo, entry: PluginEntrypointInfo): Record<string, unknown> {
  const platforms = effectivePlatforms(entry.platforms, plugin.platforms)
  return {
    plugin_id: plugin.id,
    action_id: entry.id,
    title: entry.title,
    ...(entry.description === null ? {} : { description: entry.description }),
    command: entry.command,
    ...platformsField(platforms)
  }
}

function platformCheck(plugin: InstalledPluginInfo, entry: PluginEntrypointInfo, subject: string): void {
  const platforms = effectivePlatforms(entry.platforms, plugin.platforms)
  const current = currentPluginPlatform()
  if (platforms.length > 0 && (current === null || !platforms.includes(current))) {
    throw fail('platform_unsupported', `${subject} does not support the current platform (${current ?? process.platform})`)
  }
}

// ---- link / list / unlink / enable --------------------------------------------------------

/** herdr's `validate_min_herdr_version`: required, semver, not newer than this host. */
function minHerdrVersion(manifestPath: string): string {
  let raw: unknown
  try {
    raw = parseToml(readFileSync(manifestPath, 'utf8'))['min_herdr_version']
  } catch (error) {
    throw fail('plugin_manifest_parse_failed', error instanceof Error ? error.message : String(error))
  }
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (value.length === 0) throw fail('invalid_plugin_min_herdr_version', 'plugin min_herdr_version is required')
  const parse = (text: string): number[] | null => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/u.exec(text)
    return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])]
  }
  const required = parse(value)
  if (required === null) {
    throw fail('invalid_plugin_min_herdr_version', `plugin min_herdr_version must be a semantic version like ${HERDR_COMPAT_VERSION}`)
  }
  const current = parse(HERDR_COMPAT_VERSION) as number[]
  for (let i = 0; i < 3; i++) {
    if ((required[i] as number) > (current[i] as number)) {
      throw fail('plugin_requires_newer_herdr', `plugin requires Herdr ${required.join('.')} or newer; current Herdr is ${HERDR_COMPAT_VERSION}`)
    }
    if ((required[i] as number) < (current[i] as number)) break
  }
  return required.join('.')
}

export function pluginLink(context: HerdrContext, params: Params): Result {
  return linkPlugin(store(context), params)
}

/**
 * `plugin.link` over a store, so the CLI can link with no server running, as herdr's
 * `offline_plugin_link_response` does: the registry is a file either way.
 */
export function linkPlugin(plugins: PluginStore, params: Params): Result {
  const path = str(params, 'path')
  const enabled = optBool(params, 'enabled') ?? true
  const source = params['source']
  if (source !== undefined && source !== null && (typeof source !== 'object' || Array.isArray(source))) {
    throw fail('invalid_plugin_source', '`source` must be an object')
  }
  let loaded
  try {
    loaded = loadPluginManifest(path)
  } catch (error) {
    if (error instanceof PluginManifestError) throw fail(error.code, error.message)
    throw error
  }
  const minVersion = minHerdrVersion(loaded.manifestPath)
  const { manifest, root } = loaded
  try {
    plugins.ensureUserDirs(manifest.id)
  } catch (error) {
    throw fail('plugin_user_dir_create_failed', String((error as Error).message ?? error))
  }
  const hash = hashDirectory(root)
  const record: PluginRecord = {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    platforms: manifest.platforms,
    entrypoints: manifest.entrypoints,
    ignored: manifest.ignored,
    pin: { source: root, ref: null, commit: '', contentHash: hash },
    installedHash: hash,
    installedAt: Date.now(),
    enabled,
    linkedRoot: root,
    minHerdrVersion: minVersion
  }
  try {
    plugins.save(record)
  } catch (error) {
    throw fail('plugin_registry_save_failed', error instanceof Error ? error.message : String(error))
  }
  const plugin = plugins.get(manifest.id)
  if (plugin === null) throw fail('plugin_registry_save_failed', `${manifest.id} did not register`)
  return { type: 'plugin_linked', plugin: herdrPluginInfo(plugin) }
}

export function pluginList(context: HerdrContext, params: Params): Result {
  const pluginId = optPluginId(params)
  const plugins = listPlugins(context)
    .filter((plugin) => pluginId === null || plugin.id === pluginId)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return { type: 'plugin_list', plugins: plugins.map(herdrPluginInfo) }
}

function clearPluginView(context: HerdrContext, pluginId: string): void {
  if (context.agents.view?.source === `plugin:${pluginId}`) context.agents.view = null
}

export function pluginUnlink(context: HerdrContext, params: Params): Result {
  const pluginId = normalizePluginId(str(params, 'plugin_id'))
  if (pluginId === null) throw invalidPluginId()
  let removed: boolean
  try {
    removed = store(context).forget(pluginId)
  } catch (error) {
    throw fail('plugin_registry_save_failed', error instanceof Error ? error.message : String(error))
  }
  if (removed) {
    // The plugin's panes keep running; only the records go.
    context.plugins().paneIndex.forgetPlugin(pluginId)
    clearPluginView(context, pluginId)
  }
  return { type: 'plugin_unlinked', plugin_id: pluginId, removed }
}

export function pluginSetEnabled(context: HerdrContext, params: Params, enabled: boolean): Result {
  const pluginId = normalizePluginId(str(params, 'plugin_id'))
  if (pluginId === null) throw invalidPluginId()
  let found: boolean
  try {
    found = store(context).setEnabled(pluginId, enabled)
  } catch (error) {
    if (error instanceof PluginRegistryError) throw fail('plugin_registry_save_failed', error.message)
    throw error
  }
  const plugin = found ? store(context).get(pluginId) : null
  if (plugin === null) throw fail('plugin_not_found', 'plugin not found')
  if (!enabled) clearPluginView(context, pluginId)
  return { type: enabled ? 'plugin_enabled' : 'plugin_disabled', plugin: herdrPluginInfo(plugin) }
}

// ---- actions and their logs ----------------------------------------------------------------

function availableActions(plugins: readonly InstalledPluginInfo[]): { plugin: InstalledPluginInfo; entry: PluginEntrypointInfo }[] {
  return plugins
    .filter((plugin) => !plugin.missing)
    .flatMap((plugin) => plugin.entrypoints.filter((entry) => entry.kind === 'action').map((entry) => ({ plugin, entry })))
}

export function pluginActionList(context: HerdrContext, params: Params): Result {
  const pluginId = optPluginId(params)
  const actions = availableActions(listPlugins(context))
    .filter(({ plugin }) => pluginId === null || plugin.id === pluginId)
    .map(({ plugin, entry }) => ({ qualified: `${plugin.id}.${entry.id}`, info: actionInfo(plugin, entry) }))
    .sort((a, b) => (a.qualified < b.qualified ? -1 : a.qualified > b.qualified ? 1 : 0))
  return { type: 'plugin_action_list', actions: actions.map((action) => action.info) }
}

/** herdr's `find_plugin_action`. */
function findAction(context: HerdrContext, rawPluginId: string | undefined, actionId: string): { plugin: InstalledPluginInfo; entry: PluginEntrypointInfo } {
  const plugins = listPlugins(context)
  if (rawPluginId !== undefined) {
    const pluginId = normalizePluginId(rawPluginId)
    if (pluginId === null) throw fail('invalid_plugin_id', 'invalid plugin id')
    const local = normalizeLocalId(actionId)
    if (local === null) throw fail('invalid_plugin_action_id', 'invalid action id')
    const plugin = plugins.find((candidate) => candidate.id === pluginId)
    if (plugin === undefined) throw fail('plugin_not_found', 'plugin not found')
    if (plugin.missing) throw fail('plugin_manifest_unavailable', `plugin ${pluginId} manifest is unavailable`)
    const entry = plugin.entrypoints.find((candidate) => candidate.kind === 'action' && candidate.id === local)
    if (entry === undefined) throw fail('plugin_action_not_found', 'plugin action not found')
    return { plugin, entry }
  }
  const wanted = actionId.trim()
  const matches = availableActions(plugins).filter(({ plugin, entry }) => entry.id === wanted || `${plugin.id}.${entry.id}` === wanted)
  if (matches.length === 0) throw fail('plugin_action_not_found', 'plugin action not found')
  if (matches.length > 1) throw fail('ambiguous_plugin_action', 'plugin action id matches more than one action; include plugin_id')
  return matches[0] as { plugin: InstalledPluginInfo; entry: PluginEntrypointInfo }
}

/** herdr's `PluginCommandLogInfo`. */
interface CommandLog {
  log_id: string
  plugin_id: string
  action_id?: string
  event?: string
  command: readonly string[]
  status: 'running' | 'succeeded' | 'failed'
  started_unix_ms: number
  finished_unix_ms?: number
  exit_code?: number
  stdout?: string
  stderr?: string
  error?: string
}

/** herdr's `plugin_command_logs`: the newest 200, for the server's lifetime. */
class CommandLogs {
  readonly logs: CommandLog[] = []
  next = 1
  push(log: CommandLog): void {
    this.logs.push(log)
    if (this.logs.length > 200) this.logs.splice(0, this.logs.length - 200)
  }
}
const logBooks = new WeakMap<object, CommandLogs>()
function logsOf(context: HerdrContext): CommandLogs {
  let book = logBooks.get(context.agents)
  if (book === undefined) {
    book = new CommandLogs()
    logBooks.set(context.agents, book)
  }
  return book
}

/** herdr's `PluginInvocationContext`, as `current_plugin_context` / a pane's builds it. */
function invocationContext(context: HerdrContext, correlationId: string, pinnedPaneId?: string, pinnedWorkspaceId?: string): Record<string, unknown> {
  const s = new Snapshot(context.model.runtime.snapshot(), context.agents)
  const pane = pinnedPaneId !== undefined ? s.pane(pinnedPaneId) : undefined
  const workspaceId = pane !== undefined ? s.tabFor(pane.paneId)?.workspaceId : pinnedWorkspaceId ?? s.state.activeWorkspaceId
  const workspace = workspaceId === undefined || workspaceId === null ? undefined : s.workspace(workspaceId)
  if (workspace === undefined) return { invocation_source: 'api', correlation_id: correlationId }
  const info = s.workspaceInfo(workspace)
  const tab = pane !== undefined ? s.tabFor(pane.paneId) : s.tab(workspace.activeTabId)
  const focused = pane ?? (tab === undefined ? undefined : s.pane(tab.focusedPaneId))
  const focusedInfo = focused === undefined ? undefined : s.paneInfo(focused)
  const firstTab = s.tabsOf(workspace.workspaceId)[0]
  const root = firstTab === undefined ? undefined : s.pane(panesOf(firstTab.layout)[0] ?? '')
  const workspaceCwd = focusedInfo?.cwd ?? (root !== undefined && root.cwd.length > 0 ? root.cwd : workspace.cwd)
  return {
    workspace_id: info.workspace_id,
    workspace_label: info.label,
    ...(workspaceCwd === null || workspaceCwd.length === 0 ? {} : { workspace_cwd: workspaceCwd }),
    ...(info.worktree === undefined ? {} : { worktree: info.worktree }),
    ...(tab === undefined ? {} : { tab_id: publicTabId(tab.workspaceId, tab.tabId), tab_label: s.tabInfo(tab).label }),
    ...(focusedInfo === undefined ? {} : {
      focused_pane_id: focusedInfo.pane_id,
      ...(focusedInfo.cwd === null ? {} : { focused_pane_cwd: focusedInfo.cwd }),
      ...(focusedInfo.agent === null ? {} : { focused_pane_agent: focusedInfo.agent }),
      focused_pane_status: focusedInfo.agent_status
    }),
    invocation_source: 'api',
    correlation_id: correlationId
  }
}

const CONTEXT_KEYS = [
  'workspace_id', 'workspace_label', 'workspace_cwd', 'worktree', 'tab_id', 'tab_label', 'focused_pane_id',
  'focused_pane_cwd', 'focused_pane_agent', 'focused_pane_status', 'selected_text', 'invocation_source',
  'correlation_id', 'clicked_url', 'link_handler_id'
] as const

/** herdr's `merge_plugin_context`: caller fields win, the rest are the current context's. */
function mergeContext(current: Record<string, unknown>, provided: unknown): Record<string, unknown> {
  if (provided === undefined || provided === null) return current
  if (typeof provided !== 'object' || Array.isArray(provided)) throw fail('invalid_request', '`context` must be an object')
  const merged: Record<string, unknown> = { ...current }
  for (const key of CONTEXT_KEYS) {
    const value = (provided as Record<string, unknown>)[key]
    if (value !== undefined && value !== null) merged[key] = value
  }
  return merged
}

/** herdr's plugin path env: root, config and state directories. */
function pathEnv(plugin: InstalledPluginInfo): Record<string, string> {
  return { HERDR_PLUGIN_ROOT: plugin.root, HERDR_PLUGIN_CONFIG_DIR: plugin.configDir, HERDR_PLUGIN_STATE_DIR: plugin.stateDir }
}

/** herdr's `start_plugin_command`: start it, answer with the running log, finish it later. */
function startCommand(context: HerdrContext, plugin: InstalledPluginInfo, actionId: string, command: readonly string[], invocation: Record<string, unknown>): CommandLog {
  const [program] = command
  if (program === undefined) throw fail('invalid_plugin_command', 'command must not be empty')
  const pluginContext = context.plugins()
  try {
    pluginContext.plugins.ensureUserDirs(plugin.id)
  } catch (error) {
    throw fail('plugin_user_dir_create_failed', String((error as Error).message ?? error))
  }
  const book = logsOf(context)
  const log: CommandLog = {
    log_id: `plugin-log-${book.next++}`,
    plugin_id: plugin.id,
    action_id: actionId,
    command,
    status: 'running',
    started_unix_ms: Date.now()
  }
  const env: Record<string, string> = {
    ...pathEnv(plugin),
    HERDR_SOCKET_PATH: context.socketPath,
    HERDR_ENV: '1',
    HERDR_PLUGIN_ID: plugin.id,
    HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify(invocation),
    HERDR_BIN_PATH: pluginContext.plugins.shimPath,
    HERDR_PLUGIN_ACTION_ID: actionId
  }
  if (typeof invocation['workspace_id'] === 'string') env['HERDR_WORKSPACE_ID'] = invocation['workspace_id']
  if (typeof invocation['tab_id'] === 'string') env['HERDR_TAB_ID'] = invocation['tab_id']
  if (typeof invocation['focused_pane_id'] === 'string') env['HERDR_PANE_ID'] = invocation['focused_pane_id']
  if (typeof invocation['clicked_url'] === 'string') env['HERDR_PLUGIN_CLICKED_URL'] = invocation['clicked_url']
  if (typeof invocation['link_handler_id'] === 'string') env['HERDR_PLUGIN_LINK_HANDLER_ID'] = invocation['link_handler_id']

  const argv = [programForCwd(program, plugin.root), ...command.slice(1)]
  let running: Promise<{ code: number | null; stdout: string; stderr: string; failure: string | null }>
  try {
    running = pluginContext.runner.run({ argv, cwd: plugin.root, env: { ...process.env, ...env } }).then((outcome) => ({
      code: outcome.code,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      failure: outcome.failure === null ? (outcome.timedOut ? 'plugin command timed out' : null) : outcome.stderr
    }))
  } catch (error) {
    if (error instanceof PluginBusyError) {
      const message = `maximum concurrent plugin commands reached (${error.inFlight})`
      book.push({ ...log, status: 'failed', finished_unix_ms: log.started_unix_ms, stdout: '', stderr: '', error: message })
      throw fail('plugin_command_limit_reached', message)
    }
    throw error
  }
  book.push(log)
  const snapshot = { ...log }
  running.then(
    (outcome) => {
      log.finished_unix_ms = Date.now()
      log.stdout = outcome.stdout
      log.stderr = outcome.stderr
      if (outcome.code !== null) log.exit_code = outcome.code
      if (outcome.failure !== null) log.error = outcome.failure
      log.status = outcome.failure === null && outcome.code === 0 ? 'succeeded' : 'failed'
    },
    (error: unknown) => {
      if (error instanceof PluginBusyError) {
        log.error = `maximum concurrent plugin commands reached (${error.inFlight})`
      } else {
        log.error = error instanceof Error ? error.message : String(error)
      }
      log.finished_unix_ms = Date.now()
      log.stdout = ''
      log.stderr = ''
      log.status = 'failed'
    }
  )
  return snapshot
}

/** herdr's `program_for_cwd`: a relative program with a separator is the plugin's own. */
function programForCwd(program: string, root: string): string {
  if (isAbsolute(program) || !program.includes('/')) return program
  return join(root, program.replace(/^\.\//u, ''))
}

export function pluginActionInvoke(context: HerdrContext, params: Params, requestId: string): Result {
  const { plugin, entry } = findAction(context, optStr(params, 'plugin_id'), str(params, 'action_id'))
  if (!plugin.enabled) throw fail('plugin_disabled', `plugin ${plugin.id} is disabled`)
  platformCheck(plugin, entry, `action '${plugin.id}.${entry.id}'`)
  const invocation = mergeContext(invocationContext(context, requestId), params['context'])
  const log = startCommand(context, plugin, entry.id, entry.command, invocation)
  return { type: 'plugin_action_invoked', action: actionInfo(plugin, entry), context: invocation, log }
}

export function pluginLogList(context: HerdrContext, params: Params): Result {
  const pluginId = optPluginId(params)
  const rawLimit = params['limit']
  if (rawLimit !== undefined && rawLimit !== null && (typeof rawLimit !== 'number' || !Number.isInteger(rawLimit) || rawLimit < 0)) {
    throw fail('invalid_request', '`limit` must be a non-negative integer')
  }
  const limit = Math.min(200, Math.max(1, typeof rawLimit === 'number' ? rawLimit : 50))
  const logs = logsOf(context).logs.filter((log) => pluginId === null || log.plugin_id === pluginId)
  return { type: 'plugin_log_list', logs: logs.slice(-limit).map((log) => ({ ...log })) }
}

// ---- panes ------------------------------------------------------------------------------------

const PLACEMENTS = ['overlay', 'popup', 'split', 'tab', 'zoomed'] as const
type Placement = (typeof PLACEMENTS)[number]

/** herdr's plugin-owned env keys, which a caller's `env` cannot override. */
const PROTECTED_ENV = new Set([
  'HERDR_SOCKET_PATH', 'HERDR_ENV', 'HERDR_PLUGIN_ID', 'HERDR_PLUGIN_ROOT', 'HERDR_PLUGIN_CONFIG_DIR',
  'HERDR_PLUGIN_STATE_DIR', 'HERDR_PLUGIN_ENTRYPOINT_ID', 'HERDR_PLUGIN_CONTEXT_JSON', 'HERDR_BIN_PATH'
])

/** herdr's `normalize_launch_env`. */
function launchEnv(params: Params): Record<string, string> {
  const raw = params['env']
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) throw fail('invalid_request', '`env` must be an object')
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string') throw fail('invalid_request', `env \`${key}\` must be a string`)
    if (key.length === 0) throw fail('invalid_env', 'env key must not be empty')
    if (key.includes('=')) throw fail('invalid_env', `env key ${key} must not contain '='`)
    if (key.includes('\0')) throw fail('invalid_env', 'env key must not contain NUL bytes')
    if (value.includes('\0')) throw fail('invalid_env', `env value for ${key} must not contain NUL bytes`)
    if (!PROTECTED_ENV.has(key)) env[key] = value
  }
  return env
}

function paneEnv(context: HerdrContext, plugin: InstalledPluginInfo, entrypoint: string, invocation: Record<string, unknown>, params: Params): Record<string, string> {
  try {
    context.plugins().plugins.ensureUserDirs(plugin.id)
  } catch (error) {
    throw fail('plugin_user_dir_create_failed', String((error as Error).message ?? error))
  }
  return {
    ...launchEnv(params),
    ...pathEnv(plugin),
    HERDR_SOCKET_PATH: context.socketPath,
    HERDR_ENV: '1',
    HERDR_PLUGIN_ID: plugin.id,
    HERDR_PLUGIN_ENTRYPOINT_ID: entrypoint,
    HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify(invocation),
    HERDR_BIN_PATH: context.plugins().plugins.shimPath
  }
}

function pluginPaneInfo(context: HerdrContext, paneId: string, owner: { pluginId: string; entrypointId: string }): Record<string, unknown> {
  const s = new Snapshot(context.model.runtime.snapshot(), context.agents)
  const pane = s.pane(paneId)
  if (pane === undefined) throw fail('plugin_pane_open_failed', 'plugin pane disappeared')
  return { plugin_id: owner.pluginId, entrypoint: owner.entrypointId, pane: s.paneInfo(pane) }
}

export function pluginPaneOpen(context: HerdrContext, params: Params): Result {
  const pluginId = normalizePluginId(str(params, 'plugin_id'))
  if (pluginId === null) throw invalidPluginId()
  const plugin = listPlugins(context).find((candidate) => candidate.id === pluginId)
  if (plugin === undefined) throw fail('plugin_not_found', 'plugin not found')
  if (plugin.missing) throw fail('plugin_manifest_unavailable', `plugin ${pluginId} manifest is unavailable`)
  if (!plugin.enabled) throw fail('plugin_disabled', `plugin ${pluginId} is disabled`)
  const entrypointId = normalizeLocalId(str(params, 'entrypoint'))
  if (entrypointId === null) throw fail('invalid_plugin_entrypoint', 'invalid entrypoint id')
  const entry = plugin.entrypoints.find((candidate) => candidate.kind === 'pane' && candidate.id === entrypointId)
  if (entry === undefined) throw fail('plugin_pane_not_found', `plugin pane entrypoint '${entrypointId}' not found`)
  platformCheck(plugin, entry, 'plugin pane')

  const rawPlacement = optStr(params, 'placement')
  if (rawPlacement !== undefined && !(PLACEMENTS as readonly string[]).includes(rawPlacement)) {
    throw fail('invalid_request', `unknown placement: ${rawPlacement}`)
  }
  const placement = (rawPlacement ?? declaredPlacement(entry)) as Placement
  const hasSize = params['width'] !== undefined && params['width'] !== null || params['height'] !== undefined && params['height'] !== null
  if (placement !== 'popup' && hasSize) throw fail('invalid_params', 'width and height are only supported when placement is popup')
  const rawWorkspace = optStr(params, 'workspace_id')
  const rawTarget = optStr(params, 'target_pane_id')
  const rawDirection = optStr(params, 'direction')
  if (rawDirection !== undefined && rawDirection !== 'right' && rawDirection !== 'down') throw fail('invalid_request', `unknown direction: ${rawDirection}`)
  if ((placement === 'overlay' || placement === 'popup') && (rawWorkspace !== undefined || rawTarget !== undefined || rawDirection !== undefined)) {
    throw fail('invalid_params', 'overlay and popup plugin panes target the active pane')
  }
  if ((placement === 'split' || placement === 'zoomed') && rawWorkspace !== undefined) {
    throw fail('invalid_params', 'split and zoomed plugin panes target an existing pane; use target_pane_id')
  }
  if (placement === 'tab' && (rawTarget !== undefined || rawDirection !== undefined)) {
    throw fail('invalid_params', 'tab plugin panes support workspace_id but not target_pane_id or direction')
  }
  const focus = optBool(params, 'focus') ?? false
  const cwd = optStr(params, 'cwd') ?? plugin.root
  const [program, ...args] = entry.command
  const command = programForCwd(program as string, plugin.root)
  const state = context.model.runtime.snapshot()

  if (placement === 'popup') {
    // herdr's popup: a floating box over the active pane, sized by width / height;
    // answered `ok`, as herdr's is.
    const size = (key: string): number | string | null => {
      const value = params[key]
      return typeof value === 'number' || typeof value === 'string' ? value : null
    }
    if (state.focusedPaneId === null) throw fail('no_active_pane', 'no active pane')
    const invocation = invocationContext(context, 'plugin-pane', state.focusedPaneId)
    try {
      context.model.runtime.openPopup({
        command, args, cwd, env: paneEnv(context, plugin, entry.id, invocation, params),
        title: entry.title, width: size('width'), height: size('height')
      })
    } catch (error) {
      throw fail('plugin_pane_open_failed', error instanceof Error ? error.message : String(error))
    }
    return { type: 'ok' }
  }

  let paneId: string
  if (placement === 'tab') {
    let workspaceId: string
    if (rawWorkspace !== undefined) {
      try {
        workspaceId = resolveWorkspaceId(state, rawWorkspace)
      } catch {
        throw fail('workspace_not_found', 'workspace not found')
      }
    } else if (state.activeWorkspaceId !== null) workspaceId = state.activeWorkspaceId
    else throw fail('no_active_workspace', 'no active workspace')
    const invocation = invocationContext(context, 'plugin-pane', undefined, workspaceId)
    const created = openOrFail(() => model.tabCreate(context.model, {
      workspaceId, cwd, focus, label: entry.title, command, ...(args.length === 0 ? {} : { args }),
      env: paneEnv(context, plugin, entry.id, invocation, params)
    }))
    paneId = created.paneId as string
  } else {
    // split / zoomed on the target; overlay and popup on the active pane (as a zoomed split).
    let target: string
    if (rawTarget !== undefined) {
      try {
        target = resolvePaneId(state, rawTarget)
      } catch {
        throw fail('pane_not_found', `pane ${rawTarget} not found`)
      }
    } else if (state.focusedPaneId !== null) target = state.focusedPaneId
    else throw fail('no_active_pane', 'no active pane')
    const zoom = placement !== 'split'
    const wasZoomed = context.model.runtime.state.tabOfPane(target)?.zoomed ?? false
    const invocation = invocationContext(context, 'plugin-pane', target)
    const created = openOrFail(() => model.paneSplit(context.model, {
      targetPaneId: target, direction: rawDirection ?? 'right', cwd, focus: focus || zoom, command,
      ...(args.length === 0 ? {} : { args }), env: paneEnv(context, plugin, entry.id, invocation, params)
    }))
    paneId = created.paneId as string
    if (zoom) model.paneZoom(context.model, { paneId, mode: 'on' })
    // herdr's overlay: closing it focuses the pane it covered, zoomed as it was.
    if (placement === 'overlay') context.model.runtime.noteOverlay(paneId, { focus: target, zoomed: wasZoomed })
  }
  model.paneRename(context.model, { paneId, label: entry.title })
  context.plugins().paneIndex.set(plugin.id, entry.id, paneId)
  return { type: 'plugin_pane_opened', plugin_pane: pluginPaneInfo(context, paneId, { pluginId: plugin.id, entrypointId: entry.id }) }
}

function openOrFail(open: () => { paneId?: string }): { paneId?: string } {
  let created
  try {
    created = open()
  } catch (error) {
    throw fail('plugin_pane_open_failed', error instanceof Error ? error.message : String(error))
  }
  if (created.paneId === undefined) throw fail('plugin_pane_open_failed', 'no pane was created')
  return created
}

/** A pane herdr's `plugin_panes` knows: a live pane a plugin opened. */
function pluginPane(context: HerdrContext, params: Params): { paneId: string; owner: { pluginId: string; entrypointId: string } } {
  const raw = str(params, 'pane_id')
  let paneId: string
  try {
    paneId = resolvePaneId(context.model.runtime.snapshot(), raw)
  } catch {
    throw fail('plugin_pane_not_found', 'plugin pane not found')
  }
  const owner = context.plugins().paneIndex.ownerOf(paneId)
  if (owner === null) throw fail('plugin_pane_not_found', 'plugin pane not found')
  return { paneId, owner }
}

export function pluginPaneFocus(context: HerdrContext, params: Params): Result {
  const { paneId, owner } = pluginPane(context, params)
  model.paneFocus(context.model, { paneId })
  return { type: 'plugin_pane_focused', plugin_pane: pluginPaneInfo(context, paneId, owner) }
}

export function pluginPaneClose(context: HerdrContext, params: Params): Result {
  const { paneId } = pluginPane(context, params)
  model.paneClose(context.model, { paneId })
  return { type: 'plugin_pane_closed', pane_id: str(params, 'pane_id') }
}

