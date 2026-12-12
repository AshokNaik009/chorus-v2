/**
 * herdr's session, client-shell, integration and manifest methods on its socket.
 *
 * Ported from herdr's `src/app/api.rs` (dispatch), `src/app/api/session.rs`,
 * `src/app/api/workspaces.rs` (`handle_workspace_move_block`),
 * `src/app/api/integrations.rs`, `src/app/custom_commands.rs` and the headless server's
 * client-shell handlers (`src/server/headless.rs`, `headless/notifications.rs`): this
 * daemon is herdr's headless server, and our TUI is its client shell.
 *
 * Gaps, named:
 * - `popup.close`, `product_announcement.dismiss` and `release_notes.dismiss` answer as
 *   herdr does with nothing open or current: no popups until phase 17, and no
 *   announcement or release-notes feed (`popup_not_open`, `stale_announcement`,
 *   `stale_release_notes`).
 * - `notification.show` has no `[ui.toast]` delivery setting yet, so it always goes to
 *   the attached TUIs; they show it on the status line (no toast surface until phase 17).
 * - `server.agent_manifests` reports the manifest in force per agent (bundled, cached
 *   remote, local override) and the remote feed's last check, as herdr's does.
 * - `integration.*`: claude and opencode use our own installer (hooks under the data
 *   root that speak our protocol); the other fifteen targets are herdr's integrations,
 *   installed into each agent's own directory as herdr does
 *   (`integration/herdr-targets.ts`).
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { HERDR_COMPAT_PROTOCOL } from '@leap-chorus/protocol'
import { loadStatus, type ManifestUpdateStatus } from '@leap-chorus/detect'
import { INTEGRATION_ASSET_VERSION, assetFor, installedVersionOf } from '../integration/assets.js'
import { hookPathFor, installIntegrations, settingsPathFor, uninstallIntegration } from '../integration/install.js'
import { herdrTargetStatus, installHerdrTarget, isHerdrTarget, targetEnv, uninstallHerdrTarget } from '../integration/herdr-targets.js'
import * as model from '../rpc/session-model.js'
import { RequestError } from '../rpc/params.js'
import * as agentApi from './agent-api.js'
import { workspaceReorderedEvent } from './events.js'
import { publicPaneId, publicTabId, publicWorkspaceId, resolveWorkspaceId } from './ids.js'
import { areaOf, layoutSnapshot } from './layout.js'
import type { HerdrContext } from './methods.js'
import { Snapshot } from './shapes.js'

type Params = Record<string, unknown>
type Result = { type: string } & Record<string, unknown>

const fail = (code: string, message: string): RequestError => new RequestError(code, message)

function str(params: Params, key: string): string {
  const value = params[key]
  if (typeof value !== 'string') throw fail('invalid_request', `missing field \`${key}\``)
  return value
}

/** What herdr's headless server keeps per client shell: the API title and the rate limit. */
interface ShellState {
  lastNotificationAt: number | null
  apiWindowTitle: string | null
}
const shells = new WeakMap<object, ShellState>()
function shellOf(context: HerdrContext): ShellState {
  let state = shells.get(context.agents)
  if (state === undefined) {
    state = { lastNotificationAt: null, apiWindowTitle: null }
    shells.set(context.agents, state)
  }
  return state
}

// ---- session.snapshot ------------------------------------------------------------------

/** herdr's `session_snapshot`: every workspace, tab, pane, layout and agent at once. */
export function sessionSnapshot(context: HerdrContext): Result {
  const state = context.model.runtime.snapshot()
  const s = new Snapshot(state, context.agents)
  const area = areaOf(context.model)
  const workspaces = s.workspaces()
  const tabs = workspaces.flatMap((workspace) => s.tabsOf(workspace.workspaceId))
  const active = state.activeWorkspaceId === null ? undefined : s.workspace(state.activeWorkspaceId)
  const focusedPane = active === undefined ? undefined : s.tab(active.activeTabId)?.focusedPaneId
  return {
    type: 'session_snapshot',
    snapshot: {
      version: context.version,
      protocol: HERDR_COMPAT_PROTOCOL,
      ...(active === undefined ? {} : {
        focused_workspace_id: publicWorkspaceId(active.workspaceId),
        focused_tab_id: publicTabId(active.workspaceId, active.activeTabId),
        ...(focusedPane === undefined ? {} : { focused_pane_id: publicPaneId(active.workspaceId, focusedPane) })
      }),
      workspaces: workspaces.map((workspace) => s.workspaceInfo(workspace)),
      tabs: tabs.map((tab) => s.tabInfo(tab)),
      panes: workspaces.flatMap((workspace) => s.panesOf(workspace.workspaceId)).map((pane) => s.paneInfo(pane)),
      layouts: tabs.map((tab) => layoutSnapshot(tab, area(tab))),
      agents: agentApi.agentList(context)['agents']
    }
  }
}

// ---- workspace.move_block ---------------------------------------------------------------

/**
 * herdr's `handle_workspace_move_block`: move several workspaces, in the order given, in
 * front of `before_workspace_id` (or to the end) in one step, and say so with one
 * `workspace_reordered` instead of the `workspace_moved` the diff would name.
 */
export function workspaceMoveBlock(context: HerdrContext, params: Params): Result {
  const raw = params['workspace_ids']
  if (!Array.isArray(raw) || raw.some((entry) => typeof entry !== 'string')) throw fail('invalid_request', 'missing field `workspace_ids`')
  if (raw.length === 0) throw fail('workspace_move_block_failed', 'workspace_ids must not be empty')
  const state = context.model.runtime.snapshot()
  const resolve = (id: string): string => {
    try {
      return resolveWorkspaceId(state, id)
    } catch {
      throw fail('workspace_not_found', `workspace ${id} not found`)
    }
  }
  const ids: string[] = []
  for (const requested of raw as string[]) {
    const id = resolve(requested)
    if (ids.includes(id)) throw fail('workspace_move_block_failed', `workspace ${requested} appears more than once`)
    ids.push(id)
  }
  const rawBefore = params['before_workspace_id']
  let before: string | null = null
  if (rawBefore !== undefined && rawBefore !== null) {
    if (typeof rawBefore !== 'string') throw fail('invalid_request', '`before_workspace_id` must be a string')
    before = resolve(rawBefore)
    if (ids.includes(before)) throw fail('workspace_move_block_failed', 'before_workspace_id must not be part of workspace_ids')
  }

  context.events.rewriteNext((events) => events.filter((event) => event.event !== 'workspace_moved'))
  const result = model.workspaceMoveBlock(context.model, { workspaceIds: ids, ...(before === null ? {} : { beforeWorkspaceId: before }) })
  const s = new Snapshot(context.model.runtime.snapshot(), context.agents)
  const workspaces = s.workspaces().map((workspace) => s.workspaceInfo(workspace))
  if (result.changed) {
    context.emit(workspaceReorderedEvent(ids.map(publicWorkspaceId), before === null ? null : publicWorkspaceId(before), workspaces))
  } else {
    context.events.cancelRewrite()
  }
  return { type: 'workspace_list', workspaces }
}

// ---- notifications and the window title ---------------------------------------------------

/** herdr's `sanitized_notification_text`: one line, runs of space collapsed, capped. */
function sanitizeNotification(value: string, max: number): string | null {
  let out = ''
  let previousSpace = false
  for (const raw of value) {
    const ch = raw === '\n' || raw === '\r' || raw === '\t' ? ' ' : raw
    if (/\p{Cc}/u.test(ch)) continue
    if (/\s/u.test(ch)) {
      if (previousSpace) continue
      previousSpace = true
      out += ' '
    } else {
      previousSpace = false
      out += ch
    }
    if ([...out].length >= max) break
  }
  const trimmed = out.trim()
  return trimmed.length === 0 ? null : trimmed
}

const SOUNDS = ['none', 'done', 'request'] as const
const POSITIONS = ['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const
const NOTIFICATION_RATE_LIMIT_MS = 1000

export function notificationShow(context: HerdrContext, params: Params): Result {
  const title = sanitizeNotification(str(params, 'title'), 80)
  if (title === null) throw fail('invalid_params', 'notification title is empty')
  const rawBody = params['body']
  if (rawBody !== undefined && rawBody !== null && typeof rawBody !== 'string') throw fail('invalid_request', '`body` must be a string')
  const body = typeof rawBody === 'string' ? sanitizeNotification(rawBody, 240) : null
  const sound = params['sound'] ?? 'none'
  if (!(SOUNDS as readonly unknown[]).includes(sound)) throw fail('invalid_request', `unknown variant \`${String(sound)}\`, expected one of none, done, request`)
  const position = params['position']
  if (position !== undefined && position !== null && !(POSITIONS as readonly unknown[]).includes(position)) {
    throw fail('invalid_request', `unknown variant \`${String(position)}\`, expected one of top-left, top-right, bottom-left, bottom-right`)
  }
  // herdr's `ui.toast.delivery` decides first: `off` refuses, and `terminal` / `system`
  // are for agent notifications only, so an API toast has no client surface to use.
  const delivery = context.toastDelivery?.() ?? 'herdr'
  if (delivery === 'off') return { type: 'notification_show', shown: false, reason: 'disabled' }
  if (delivery !== 'herdr') return { type: 'notification_show', shown: false, reason: 'no_foreground_client' }
  const shell = shellOf(context)
  const now = Date.now()
  if (shell.lastNotificationAt !== null && now - shell.lastNotificationAt < NOTIFICATION_RATE_LIMIT_MS) {
    return { type: 'notification_show', shown: false, reason: 'rate_limited' }
  }
  const sent = context.toShellClients({
    type: 'event',
    event: 'client.notification',
    title,
    body,
    sound: sound as (typeof SOUNDS)[number],
    ...(typeof position === 'string' ? { position: position as (typeof POSITIONS)[number] } : {})
  })
  if (sent === 0) return { type: 'notification_show', shown: false, reason: 'no_foreground_client' }
  shell.lastNotificationAt = now
  return { type: 'notification_show', shown: true, reason: 'shown' }
}

/** herdr's `sanitize_window_title_text`: no ESC, BEL, ST or controls; 200 characters. */
function sanitizeWindowTitle(value: string): string | null {
  const kept = [...value].filter((ch) => ch !== '\u001b' && ch !== '\u0007' && ch !== '\u009c' && !/\p{Cc}/u.test(ch)).slice(0, 200)
  const trimmed = kept.join('').trim()
  return trimmed.length === 0 ? null : trimmed
}

export function windowTitle(context: HerdrContext, params: Params, set: boolean): Result {
  let title: string | null = null
  if (set) {
    title = sanitizeWindowTitle(str(params, 'title'))
    if (title === null) throw fail('invalid_params', 'window title is empty')
  }
  // An explicit title holds until cleared; clearing hands the title back to the
  // client, which restores `ui.window_title` (or leaves the terminal's own when empty).
  shellOf(context).apiWindowTitle = title
  const changed = context.toShellClients({ type: 'event', event: 'client.window_title', title }) > 0
  return { type: 'client_window_title', changed, reason: changed ? (set ? 'set' : 'cleared') : 'no_foreground_client' }
}

// ---- herdr surfaces we do not have, answered as herdr answers with nothing current ---------

export function clientShellSurfaceSet(): Result {
  throw fail('connection_local_only', 'client_shell.surface.set is only available through a client shell endpoint')
}

export function popupClose(context: HerdrContext): Result {
  if (!context.model.runtime.closePopup()) throw fail('popup_not_open', 'no popup is open')
  return { type: 'ok' }
}

export function productAnnouncementDismiss(_: HerdrContext, params: Params): Result {
  str(params, 'id')
  str(params, 'version')
  throw fail('stale_announcement', 'the product announcement is no longer current')
}

export function releaseNotesDismiss(_: HerdrContext, params: Params): Result {
  str(params, 'version')
  throw fail('stale_release_notes', 'the release notes are no longer current')
}

// ---- agent manifests --------------------------------------------------------------------------

/** herdr's `AgentManifestInfo` (`agent_manifest_infos`): the source in force and the remote feed's state. */
function manifestInfos(context: HerdrContext, status: ManifestUpdateStatus): Record<string, unknown>[] {
  const registry = context.model.runtime.detector.registry
  return registry.ids.flatMap((agent) => {
    const loaded = registry.get(agent)
    if (loaded === null) return []
    const version = loaded.compiled.manifest.version
    const remote = status.agents[agent]
    return [{
      agent,
      // herdr's `ManifestSource::label` / `kind`.
      source: loaded.source === 'bundled' ? 'bundled' : loaded.source === 'remote' ? `remote:${loaded.path ?? ''}` : (loaded.path ?? 'local override'),
      source_kind: loaded.source === 'bundled' ? 'bundled' : loaded.source === 'remote' ? 'remote' : 'local override',
      ...(version === null ? {} : { active_version: version }),
      ...(loaded.cachedRemoteVersion === null ? {} : { cached_remote_version: loaded.cachedRemoteVersion }),
      local_override_shadowing_remote: loaded.localOverrideShadowingRemote,
      ...(remote === undefined ? {} : {
        ...(remote.lastCheckedUnix === null ? {} : { remote_last_checked_unix: remote.lastCheckedUnix }),
        remote_update_result: remote.lastResult,
        ...(remote.lastError === null ? {} : { remote_update_error: remote.lastError })
      }),
      ...(loaded.warning === null ? {} : { warning: loaded.warning })
    }]
  })
}

function manifestStatus(context: HerdrContext): ManifestUpdateStatus {
  const root = context.model.runtime.detector.registry.remoteStateRoot
  return root === null ? { lastCheckUnix: null, lastResult: null, agents: {} } : loadStatus(root)
}

export function agentManifests(context: HerdrContext): Result {
  const status = manifestStatus(context)
  return {
    type: 'agent_manifest_status',
    ...(status.lastCheckUnix === null ? {} : { last_check_unix: status.lastCheckUnix }),
    ...(status.lastResult === null ? {} : { last_result: status.lastResult }),
    manifests: manifestInfos(context, status)
  }
}

export function reloadAgentManifests(context: HerdrContext): Result {
  context.model.runtime.detector.registry.reload()
  return { type: 'agent_manifest_reload', manifests: manifestInfos(context, manifestStatus(context)) }
}

// ---- integrations ----------------------------------------------------------------------------

/** herdr's `IntegrationTarget`, in its order, with the command each looks for on `PATH`. */
const TARGETS: readonly (readonly [string, readonly string[]])[] = [
  ['pi', ['pi']], ['omp', ['omp']], ['claude', ['claude']], ['codex', ['codex']], ['copilot', ['copilot']],
  ['devin', ['devin']], ['droid', ['droid']], ['kimi', ['kimi']], ['opencode', ['opencode']],
  ['kilo', ['kilo', 'kilo-code']], ['hermes', ['hermes']], ['qodercli', ['qodercli']], ['qwen', ['qwen']],
  ['cursor', ['cursor-agent']], ['mastracode', ['mastracode']], ['antigravity_cli', ['agy']], ['grok', ['grok']]
]

function onPath(command: string): boolean {
  for (const dir of (process.env['PATH'] ?? '').split(':')) {
    if (dir.length > 0 && existsSync(`${dir}/${command}`)) return true
  }
  return false
}

interface TargetStatus {
  readonly state: 'not_installed' | 'current' | 'outdated'
  readonly path: string
  readonly installedVersion: number | null
  readonly expectedVersion: number
}

/** herdr's `integration_status_at`, over herdr's installer or ours (claude, opencode). */
function integrationStatus(context: HerdrContext, target: string): TargetStatus {
  if (isHerdrTarget(target)) return herdrTargetStatus(target, targetEnv(context.integrations().home))
  const path = hookPathFor(context.integrations(), target)
  const none: TargetStatus = { state: 'not_installed', path, installedVersion: null, expectedVersion: INTEGRATION_ASSET_VERSION }
  if (assetFor(target) === null || !existsSync(path)) return none
  let version: number | null = null
  try {
    version = installedVersionOf(readFileSync(path, 'utf8'))
  } catch {
    version = null
  }
  return { ...none, state: version !== null && version >= INTEGRATION_ASSET_VERSION ? 'current' : 'outdated', installedVersion: version }
}

/** herdr's `integration_target_label`: the enum value, but `antigravity-cli` for the CLI. */
function targetLabel(target: string): string {
  return target === 'antigravity_cli' ? 'antigravity-cli' : target
}

/** herdr's `codex_standalone_binary_available`: codex installed without being on `PATH`. */
function codexStandalone(context: HerdrContext): boolean {
  const t = targetEnv(context.integrations().home)
  const codexHome = t.env['CODEX_HOME']
  const releases = join(codexHome !== undefined && codexHome.length > 0 ? codexHome : join(t.home, '.codex'), 'packages', 'standalone', 'releases')
  try {
    return readdirSync(releases).some((entry) => existsSync(join(releases, entry, 'bin', 'codex')))
  } catch {
    return false
  }
}

/**
 * herdr's `integration_recommendations`. `path`, `installed_version` and
 * `expected_version` are herdr's `IntegrationStatus` fields, carried so the CLI's
 * `integration status` can print herdr's line.
 */
export function integrationList(context: HerdrContext): Result {
  return {
    type: 'integration_list',
    integrations: TARGETS.map(([target, commands]) => {
      const status = integrationStatus(context, target)
      return {
        target,
        label: targetLabel(target),
        command: commands[0],
        available: commands.some(onPath) || (target === 'codex' && codexStandalone(context)) || status.state !== 'not_installed',
        state: status.state,
        path: status.path,
        ...(status.installedVersion === null ? {} : { installed_version: status.installedVersion }),
        expected_version: status.expectedVersion
      }
    })
  }
}

function integrationTarget(params: Params): string {
  const target = str(params, 'target')
  if (!TARGETS.some(([known]) => known === target)) {
    throw fail('invalid_request', `unknown variant \`${target}\`, expected one of ${TARGETS.map(([known]) => known).join(', ')}`)
  }
  return target
}

export function integrationInstall(context: HerdrContext, params: Params): Result {
  const target = integrationTarget(params)
  if (isHerdrTarget(target)) {
    try {
      return { type: 'integration_install', target, details: { messages: installHerdrTarget(target, targetEnv(context.integrations().home)) } }
    } catch (error) {
      throw fail('integration_install_failed', error instanceof Error ? error.message : String(error))
    }
  }
  if (assetFor(target) === null) {
    throw fail('integration_install_failed', `no ${targetLabel(target)} integration is available in this host yet`)
  }
  const [outcome] = installIntegrations(context.integrations(), { agents: [target] })
  if (outcome === undefined || !outcome.installed) throw fail('integration_install_failed', outcome?.result ?? 'install failed')
  const settingsPath = settingsPathFor(context.integrations(), target)
  const messages = target === 'opencode'
    ? [`installed opencode integration plugin to ${outcome.hookPath}`, ...(settingsPath === null ? [] : [`ensured opencode plugin config at ${settingsPath}`])]
    : [`installed ${target} integration hook to ${outcome.hookPath}`, ...(settingsPath === null ? [] : [`ensured ${target} settings at ${settingsPath}`])]
  if (outcome.warning !== null) messages.push(outcome.warning)
  return { type: 'integration_install', target, details: { messages } }
}

export function integrationUninstall(context: HerdrContext, params: Params): Result {
  const target = integrationTarget(params)
  if (isHerdrTarget(target)) {
    try {
      return { type: 'integration_uninstall', target, details: { messages: uninstallHerdrTarget(target, targetEnv(context.integrations().home)) } }
    } catch (error) {
      throw fail('integration_uninstall_failed', error instanceof Error ? error.message : String(error))
    }
  }
  if (assetFor(target) === null) {
    throw fail('integration_uninstall_failed', `no ${targetLabel(target)} integration is available in this host yet`)
  }
  let outcome
  try {
    outcome = uninstallIntegration(context.integrations(), target)
  } catch (error) {
    throw fail('integration_uninstall_failed', error instanceof Error ? error.message : String(error))
  }
  const messages = [
    outcome.removedHook ? `removed ${target} hook at ${outcome.hookPath}` : `no ${target} hook found at ${outcome.hookPath}`
  ]
  if (outcome.settingsPath !== null) {
    messages.push(outcome.updatedSettings
      ? `removed herdr ${target} hook entries from ${outcome.settingsPath}`
      : `no herdr ${target} hook entries found in ${outcome.settingsPath}`)
  }
  return { type: 'integration_uninstall', target, details: { messages } }
}
