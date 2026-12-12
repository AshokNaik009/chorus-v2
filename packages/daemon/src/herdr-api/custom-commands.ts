/**
 * herdr's `[[keys.command]]` custom commands: the endpoint's command registry and
 * `command.invoke`.
 *
 * Ported from herdr's `src/app/custom_commands.rs` (`EndpointCommandRegistry`,
 * `handle_command_invoke`, `focus_client_shell_command_target`,
 * `execute_custom_command_binding`, `custom_command_env`, `spawn_custom_command`,
 * `spawn_pane_command`) and `src/platform/*` (`detached_custom_command_process`: `/bin/sh -lc`;
 * a pane command: `/bin/sh -c`).
 *
 * - **Ids.** Each config load issues a fresh namespace (`cmd_<pid>-<nanos>-<n>_<index>`),
 *   so an id from before a reload answers `command_not_found` ("manifest is stale").
 *   A command whose keys all failed to bind is not registered, as herdr's.
 * - **Target.** `pane_id`, else `tab_id`, else `workspace_id` is focused first, with
 *   herdr's parent checks (`command_target_mismatch`).
 * - **Types.** `shell` runs detached in the focused pane's cwd with herdr's
 *   `HERDR_ACTIVE_*` variables; `pane` runs in a new split beside the focused pane,
 *   focused and zoomed (herdr's overlay pane); `popup` opens herdr's floating popup;
 *   `plugin_action` invokes the plugin action named by `command`.
 *   When an overlay pane's command exits, the pane it covered is focused again and
 *   zoomed as it was (`SessionRuntime.noteOverlay`).
 */
import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { resolveKeymap, type Config, type CustomCommandConfig } from '@leap-chorus/core'
import type { ClientShellCommand } from '@leap-chorus/protocol'
import * as model from '../rpc/session-model.js'
import { RequestError } from '../rpc/params.js'
import { liveCwd } from '../cwd.js'
import { publicPaneId, publicTabId, publicWorkspaceId, resolvePaneId, resolveTabId, resolveWorkspaceId } from './ids.js'
import type { HerdrContext } from './methods.js'
import * as pluginApi from './plugin-api.js'

export interface CustomCommandEntry {
  readonly commandId: string
  /** Index into `keys.command`. */
  readonly index: number
  readonly labels: readonly string[]
  readonly command: CustomCommandConfig
}

let nextNamespace = 1

/** herdr's `new_command_namespace`. */
function newNamespace(): string {
  const nanos = BigInt(Date.now()) * 1_000_000n + (process.hrtime.bigint() % 1_000_000n)
  return `${process.pid}-${nanos}-${nextNamespace++}`
}

/** herdr's `EndpointCommandRegistry`, for one loaded config. */
export class CustomCommandRegistry {
  readonly entries: readonly CustomCommandEntry[]

  constructor(config: Config) {
    const namespace = newNamespace()
    const labels = new Map<number, string[]>()
    for (const entry of resolveKeymap(config).entries) {
      if (!entry.command.startsWith('custom.command:')) continue
      const index = Number(entry.command.slice('custom.command:'.length))
      const list = labels.get(index) ?? []
      if (!list.includes(entry.label)) list.push(entry.label)
      labels.set(index, list)
    }
    const entries: CustomCommandEntry[] = []
    config.keys.commands.forEach((command, index) => {
      const bound = labels.get(index)
      if (bound === undefined) return
      entries.push({ commandId: `cmd_${namespace}_${entries.length}`, index, labels: bound, command })
    })
    this.entries = entries
  }

  /** herdr's `client_shell_command_manifest`, plus the config index the client binds by. */
  manifest(): ClientShellCommand[] {
    return this.entries.map((entry) => ({
      command_id: entry.commandId,
      binding_label: entry.labels.join(' / '),
      binding_labels: [...entry.labels],
      action: entry.command.type,
      ...(entry.command.description === null ? {} : { description: entry.command.description }),
      index: entry.index
    }))
  }

  find(commandId: string): CustomCommandEntry | undefined {
    return this.entries.find((entry) => entry.commandId === commandId)
  }
}

function fail(code: string, message: string): RequestError {
  return new RequestError(code, message)
}

function optString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw fail('invalid_request', `\`${key}\` must be a string`)
  return value
}

/** herdr's `handle_command_invoke`. */
export async function commandInvoke(context: HerdrContext, params: Record<string, unknown>, requestId: string): Promise<{ type: string }> {
  const commandId = params['command_id']
  if (typeof commandId !== 'string' || commandId.length === 0) throw fail('invalid_request', 'missing field `command_id`')
  const entry = context.customCommands?.().find(commandId)
  if (entry === undefined) throw fail('command_not_found', 'custom command manifest is stale; reload configuration')
  focusTarget(context, params)
  try {
    await execute(context, entry.command, requestId)
  } catch (error) {
    if (error instanceof RequestError) throw error
    throw fail('command_failed', error instanceof Error ? error.message : String(error))
  }
  return { type: 'ok' }
}

/** herdr's `focus_client_shell_command_target`. */
function focusTarget(context: HerdrContext, params: Record<string, unknown>): void {
  const state = context.model.runtime.snapshot()
  const workspaceRaw = optString(params, 'workspace_id')
  const tabRaw = optString(params, 'tab_id')
  const paneRaw = optString(params, 'pane_id')
  const workspaceMatches = (workspaceId: string): void => {
    if (workspaceRaw !== undefined && resolveOr(() => resolveWorkspaceId(state, workspaceRaw)) !== workspaceId) {
      throw fail('command_target_mismatch', 'command target does not belong to the requested workspace')
    }
  }
  if (paneRaw !== undefined) {
    const paneId = resolveOr(() => resolvePaneId(state, paneRaw))
    const tab = paneId === null ? undefined : state.tabs.find((candidate) => containsPane(candidate.layout, paneId))
    if (paneId === null || tab === undefined) throw fail('pane_not_found', `pane not found: ${paneRaw}`)
    workspaceMatches(tab.workspaceId)
    if (tabRaw !== undefined && resolveOr(() => resolveTabId(state, tabRaw)) !== tab.tabId) {
      throw fail('command_target_mismatch', 'command pane does not belong to the requested tab')
    }
    model.paneFocus(context.model, { paneId })
    return
  }
  if (tabRaw !== undefined) {
    const tabId = resolveOr(() => resolveTabId(state, tabRaw))
    const tab = state.tabs.find((candidate) => candidate.tabId === tabId)
    if (tab === undefined) throw fail('tab_not_found', `tab not found: ${tabRaw}`)
    workspaceMatches(tab.workspaceId)
    model.tabFocus(context.model, { tabId: tab.tabId })
    return
  }
  if (workspaceRaw !== undefined) {
    const workspaceId = resolveOr(() => resolveWorkspaceId(state, workspaceRaw))
    if (workspaceId === null) throw fail('workspace_not_found', `workspace not found: ${workspaceRaw}`)
    model.workspaceFocus(context.model, { workspaceId })
  }
}

function resolveOr(resolve: () => string): string | null {
  try {
    return resolve()
  } catch {
    return null
  }
}

function containsPane(node: { type: string; paneId?: string; first?: unknown; second?: unknown }, paneId: string): boolean {
  if (node.type === 'pane') return node.paneId === paneId
  return containsPane(node.first as typeof node, paneId) || containsPane(node.second as typeof node, paneId)
}

/** herdr's `custom_command_env`: the socket, the binary, and the active ids and cwd. */
async function commandEnv(context: HerdrContext): Promise<{ env: Record<string, string>; cwd: string | undefined }> {
  const env: Record<string, string> = { HERDR_SOCKET_PATH: context.socketPath, HERDR_ENV: '1' }
  try {
    env['HERDR_BIN_PATH'] = context.plugins().plugins.shimPath
  } catch {
    // No plugin store: the variable is optional.
  }
  const state = context.model.runtime.state
  const workspaceId = state.activeWorkspaceId
  let cwd: string | undefined
  if (workspaceId !== null) {
    env['HERDR_ACTIVE_WORKSPACE_ID'] = publicWorkspaceId(workspaceId)
    const tab = state.activeTab
    if (tab !== null && tab !== undefined) env['HERDR_ACTIVE_TAB_ID'] = publicTabId(workspaceId, tab.id)
    const paneId = state.focusedPaneId
    if (paneId !== null) {
      env['HERDR_ACTIVE_PANE_ID'] = publicPaneId(workspaceId, paneId)
      const pane = state.panes.get(paneId)
      const live = pane?.sessionId === null || pane?.sessionId === undefined ? undefined : context.model.sessions.get(pane.sessionId)
      const pid = live?.pid ?? null
      const found = (pid === null ? null : await liveCwd(pid)) ?? (pane?.cwd || null)
      if (found !== null) {
        env['HERDR_ACTIVE_PANE_CWD'] = found
        if (existsSync(found) && statSync(found).isDirectory()) cwd = found
      }
    }
  }
  return { env, cwd }
}

/** herdr's `execute_custom_command_binding`. */
async function execute(context: HerdrContext, command: CustomCommandConfig, requestId: string): Promise<void> {
  if (command.type === 'plugin_action') {
    pluginApi.pluginActionInvoke(context, { action_id: command.command }, requestId)
    return
  }
  const { env, cwd } = await commandEnv(context)
  if (command.type === 'shell') {
    // herdr's `detached_custom_command_process`: `/bin/sh -lc`, stdio to /dev/null.
    await new Promise<void>((resolve, reject) => {
      const child = spawn('/bin/sh', ['-lc', command.command], {
        cwd,
        env: { ...process.env, ...env },
        detached: true,
        stdio: 'ignore'
      })
      child.once('error', reject)
      child.once('spawn', () => {
        child.unref()
        resolve()
      })
    })
    return
  }
  if (command.type === 'popup') {
    // herdr's `spawn_popup_shell_command`: a floating box sized by `width` / `height`.
    context.model.runtime.openPopup({
      command: '/bin/sh',
      args: ['-c', command.command],
      env,
      ...(cwd === undefined ? {} : { cwd }),
      title: null,
      width: command.width ?? null,
      height: command.height ?? null
    })
    return
  }
  // `pane`: herdr's `spawn_pane_command`, a pane beside the focused one, focused and zoomed.
  const focused = context.model.runtime.state.focusedPaneId
  if (focused === null) throw new Error('no focused pane')
  const zoomed = context.model.runtime.state.tabOfPane(focused)?.zoomed ?? false
  const split = model.paneSplit(context.model, {
    targetPaneId: focused,
    direction: 'right',
    focus: true,
    command: '/bin/sh',
    args: ['-c', command.command],
    env,
    ...(cwd === undefined ? {} : { cwd })
  })
  model.paneZoom(context.model, { ...(split.paneId === undefined ? {} : { paneId: split.paneId }), mode: 'on' })
  if (split.paneId !== undefined) context.model.runtime.noteOverlay(split.paneId, { focus: focused, zoomed })
}
