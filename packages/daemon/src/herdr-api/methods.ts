/**
 * herdr's socket methods, over our session model.
 *
 * Each handler takes herdr's snake_case params with public ids, calls the same model
 * function our own protocol uses, and answers with herdr's tagged result
 * (`{type: 'pane_info', pane: …}`). The result `type` per method follows herdr's
 * `src/app/api/*.rs` handlers, not a guess from the name: `workspace.focus` answers
 * `workspace_info`, `tab.move` answers `tab_list`, `pane.close` answers `ok`.
 *
 * Methods not in this table answer `unknown_method`, which is what herdr answers for a
 * method it does not have; `HERDR-PARITY.md` counts what is here.
 */
import { LEGACY_PROTOCOL } from '@leap-chorus/input'
import { neighbor, placementOf, type PaneDirection, type Rect } from '@leap-chorus/core'
import { HERDR_COMPAT_PROTOCOL, type TabRecord } from '@leap-chorus/protocol'
import * as model from '../rpc/session-model.js'
import { RequestError } from '../rpc/params.js'
import { snapshotToText } from '../snapshot.js'
import type { ModelContext } from '../rpc/session-model.js'
import { publicPaneId, publicTabId, publicWorkspaceId, resolvePaneId, resolveTabId, resolveWorkspaceId } from './ids.js'
import { encodeKeyCombos } from './keys.js'
import { areaOf, coreNode, layoutDescription, layoutSnapshot } from './layout.js'
import { processInfo } from './process-info.js'
import { Snapshot } from './shapes.js'
import type { AgentBook } from './agents.js'
import type { EventMessage } from '@leap-chorus/protocol'
import type { PluginContext } from '../rpc/plugins.js'
import type { IntegrationOptions } from '../integration/install.js'
import type { EventEnvelope, EventHub } from './events.js'
import * as agentApi from './agent-api.js'
import * as pluginApi from './plugin-api.js'
import * as customCommands from './custom-commands.js'
import type { CustomCommandRegistry } from './custom-commands.js'
import * as sessionApi from './session-api.js'
import * as worktreeApi from './worktree-api.js'

/** What the daemon gives herdr's front door. */
export interface HerdrHost {
  readonly model: ModelContext
  /** herdr-ts's version, reported by `ping`. */
  readonly version: string
  stop(): void
  reloadConfig(): { ok: boolean; problems: readonly { message: string }[] }
  /** An installed plugin, for plugin-owned agent views. */
  plugin(id: string): { readonly enabled: boolean } | null
  /** The plugin store, the one command runner and the plugin pane records. */
  plugins(): PluginContext
  /** Where hooks go and whose `$HOME` the agents' settings are under. */
  integrations(): IntegrationOptions
  /** herdr's `worktrees.directory`, expanded. */
  worktreeDirectory(): string
  /** herdr's `[session]`: whether restored panes resume their agents, and how far apart. Absent means never. */
  sessionConfig?(): { readonly resumeAgentsOnRestore: boolean; readonly startupPerAgentDelayMs: number }
  /** herdr's `ui.toast.delivery`; absent means `herdr`. */
  toastDelivery?(): 'off' | 'herdr' | 'terminal' | 'system'
  /** Send to the attached TUIs (herdr's client shells); how many received it. */
  toShellClients(event: EventMessage): number
  /** herdr's endpoint command registry for the loaded `[[keys.command]]`. */
  customCommands?(): CustomCommandRegistry
}

export interface HerdrContext extends HerdrHost {
  /** Agent names, reported metadata and tokens (`agents.ts`). */
  readonly agents: AgentBook
  /** Something the snapshot diff cannot see changed: send herdr's events for it. */
  notify(change: { panes?: readonly string[]; workspaces?: readonly string[] }): void
  /** Something the agent book saves with the session changed: write the session file soon. */
  persist(): void
  /** Send one of herdr's events as is (a handler-owned event: `worktree_created`, …). */
  emit(event: EventEnvelope): void
  /** The hub, for a handler that names the change its own action makes. */
  readonly events: EventHub
  /** This socket's path: plugin commands get it as `HERDR_SOCKET_PATH`. */
  readonly socketPath: string
}

type Params = Record<string, unknown>
type Result = { type: string } & Record<string, unknown>
/** `requestId` is the request's `id`, herdr's plugin `correlation_id`. */
type Handler = (context: HerdrContext, params: Params, requestId: string) => Result | Promise<Result>


// ---- param readers (herdr's names, herdr's error code) ----------------------------

function invalid(message: string): RequestError {
  return new RequestError('invalid_request', message)
}
function str(params: Params, key: string): string {
  const value = params[key]
  if (typeof value !== 'string' || value.length === 0) throw invalid(`missing field \`${key}\``)
  return value
}
function optStr(params: Params, key: string): string | undefined {
  const value = params[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw invalid(`\`${key}\` must be a string`)
  return value
}
function optBool(params: Params, key: string): boolean | undefined {
  const value = params[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw invalid(`\`${key}\` must be a boolean`)
  return value
}
function optNum(params: Params, key: string): number | undefined {
  const value = params[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid(`\`${key}\` must be a number`)
  return value
}
function int(params: Params, key: string): number {
  const value = optNum(params, key)
  if (value === undefined || !Number.isInteger(value) || value < 0) throw invalid(`missing field \`${key}\``)
  return value
}
function optEnv(params: Params): Record<string, string> | undefined {
  const value = params['env']
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) throw invalid('`env` must be an object')
  const env: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') throw invalid(`env \`${key}\` must be a string`)
    env[key] = entry
  }
  return env
}
const defined = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T

// ---- helpers ----------------------------------------------------------------------

function snap(context: HerdrContext): Snapshot {
  return new Snapshot(context.model.runtime.snapshot(), context.agents)
}
function workspaceOf(context: HerdrContext, params: Params, key = 'workspace_id'): string {
  return resolveWorkspaceId(context.model.runtime.snapshot(), str(params, key))
}
function tabOf(context: HerdrContext, params: Params, key = 'tab_id'): string {
  return resolveTabId(context.model.runtime.snapshot(), str(params, key))
}
/** A pane id, or the focused pane when the schema makes it optional and it is absent. */
function paneOf(context: HerdrContext, params: Params, key = 'pane_id', optional = false): string {
  const raw = optStr(params, key)
  const state = context.model.runtime.snapshot()
  if (raw === undefined) {
    if (optional && state.focusedPaneId !== null) return state.focusedPaneId
    throw invalid(`missing field \`${key}\``)
  }
  return resolvePaneId(state, raw)
}
function workspaceInfo(context: HerdrContext, workspaceId: string) {
  const s = snap(context)
  const record = s.workspace(workspaceId)
  if (record === undefined) throw new RequestError('workspace_not_found', `workspace ${workspaceId} not found`)
  return s.workspaceInfo(record)
}
function tabInfo(context: HerdrContext, tabId: string) {
  const s = snap(context)
  const record = s.tab(tabId)
  if (record === undefined) throw new RequestError('tab_not_found', `tab ${tabId} not found`)
  return s.tabInfo(record)
}
function paneInfo(context: HerdrContext, paneId: string) {
  const s = snap(context)
  const record = s.pane(paneId)
  if (record === undefined) throw new RequestError('pane_not_found', `pane ${paneId} not found`)
  return s.paneInfo(record)
}
function rootPaneOf(context: HerdrContext, tabId: string): string {
  const tab = snap(context).tab(tabId)
  if (tab === undefined) throw new RequestError('tab_not_found', `tab ${tabId} not found`)
  return tab.focusedPaneId
}
function session(context: HerdrContext, paneId: string) {
  const pane = context.model.runtime.state.panes.get(paneId)
  const live = pane?.sessionId === null || pane?.sessionId === undefined ? undefined : context.model.sessions.get(pane.sessionId)
  if (live === undefined || !live.alive) throw new RequestError('pane_send_failed', `pane ${paneId} has no running terminal`)
  return live
}

// ---- the table --------------------------------------------------------------------

export const METHODS: Readonly<Record<string, Handler>> = {
  // herdr's `ServerCapabilities`. No live handoff (excluded) and no herdr endpoint wire;
  // generation 1 is the one our own CLI and TUI speak, which `herdr status` compares.
  ping: (context) => ({
    type: 'pong',
    version: context.version,
    protocol: HERDR_COMPAT_PROTOCOL,
    capabilities: {
      live_handoff: false,
      detached_server_daemon: true,
      endpoint_protocol_generation: 1,
      surface_interest: false,
      health_check: false,
      ssh_agent_registration: false
    }
  }),

  'server.stop': (context) => {
    // Answer first; the socket closes as the daemon stops.
    setImmediate(() => context.stop())
    return { type: 'ok' }
  },
  'server.reload_config': (context) => {
    const result = context.reloadConfig()
    return {
      type: 'config_reload',
      // herdr's `ConfigReloadStatus`: applied, partial (applied with diagnostics), or
      // failed (unreadable or unparseable; the current config is kept).
      status: result.ok ? (result.problems.length === 0 ? 'applied' : 'partial') : 'failed',
      diagnostics: result.problems.map((problem) => problem.message)
    }
  },
  'server.agent_manifests': (context) => sessionApi.agentManifests(context),
  'server.reload_agent_manifests': (context) => sessionApi.reloadAgentManifests(context),

  // ---- session, client shell (herdr's `session.rs` and the headless server's handlers)
  'session.snapshot': (context) => sessionApi.sessionSnapshot(context),
  'notification.show': (context, params) => sessionApi.notificationShow(context, params),
  'client.window_title.set': (context, params) => sessionApi.windowTitle(context, params, true),
  'client.window_title.clear': (context, params) => sessionApi.windowTitle(context, params, false),
  'client_shell.surface.set': () => sessionApi.clientShellSurfaceSet(),
  'command.invoke': (context, params, requestId) => customCommands.commandInvoke(context, params, requestId),
  'popup.close': (context) => sessionApi.popupClose(context),
  'product_announcement.dismiss': (context, params) => sessionApi.productAnnouncementDismiss(context, params),
  'release_notes.dismiss': (context, params) => sessionApi.releaseNotesDismiss(context, params),

  // ---- integrations (herdr's `integrations.rs`)
  'integration.list': (context) => sessionApi.integrationList(context),
  'integration.install': (context, params) => sessionApi.integrationInstall(context, params),
  'integration.uninstall': (context, params) => sessionApi.integrationUninstall(context, params),

  // ---- worktrees (herdr's `worktrees.rs`)
  'worktree.list': (context, params) => worktreeApi.worktreeList(context, params),
  'worktree.create': (context, params) => worktreeApi.worktreeCreate(context, params, context.worktreeDirectory()),
  'worktree.open': (context, params) => worktreeApi.worktreeOpen(context, params),
  'worktree.remove': (context, params) => worktreeApi.worktreeRemove(context, params),

  // ---- plugins (herdr's `plugins/`)
  'plugin.link': (context, params) => pluginApi.pluginLink(context, params),
  'plugin.list': (context, params) => pluginApi.pluginList(context, params),
  'plugin.unlink': (context, params) => pluginApi.pluginUnlink(context, params),
  'plugin.enable': (context, params) => pluginApi.pluginSetEnabled(context, params, true),
  'plugin.disable': (context, params) => pluginApi.pluginSetEnabled(context, params, false),
  'plugin.action.list': (context, params) => pluginApi.pluginActionList(context, params),
  'plugin.action.invoke': (context, params, requestId) => pluginApi.pluginActionInvoke(context, params, requestId),
  'plugin.log.list': (context, params) => pluginApi.pluginLogList(context, params),
  'plugin.pane.open': (context, params) => pluginApi.pluginPaneOpen(context, params),
  'plugin.pane.focus': (context, params) => pluginApi.pluginPaneFocus(context, params),
  'plugin.pane.close': (context, params) => pluginApi.pluginPaneClose(context, params),

  // ---- workspaces
  'workspace.list': (context) => {
    const s = snap(context)
    return { type: 'workspace_list', workspaces: s.workspaces().map((w) => s.workspaceInfo(w)) }
  },
  'workspace.get': (context, params) => ({ type: 'workspace_info', workspace: workspaceInfo(context, workspaceOf(context, params)) }),
  'workspace.create': (context, params) => {
    const created = model.workspaceCreate(context.model, defined({
      cwd: optStr(params, 'cwd'),
      label: optStr(params, 'label'),
      focus: optBool(params, 'focus') ?? false,
      env: optEnv(params),
      sourceWorkspaceId: optStr(params, 'source_workspace_id') === undefined
        ? undefined
        : workspaceOf(context, params, 'source_workspace_id')
    }))
    const workspaceId = created.workspaceId as string
    const tabId = created.tabId as string
    return {
      type: 'workspace_created',
      workspace: workspaceInfo(context, workspaceId),
      tab: tabInfo(context, tabId),
      root_pane: paneInfo(context, created.paneId ?? rootPaneOf(context, tabId))
    }
  },
  'workspace.focus': (context, params) => {
    const workspaceId = workspaceOf(context, params)
    model.workspaceFocus(context.model, { workspaceId })
    return { type: 'workspace_info', workspace: workspaceInfo(context, workspaceId) }
  },
  'workspace.rename': (context, params) => {
    const workspaceId = workspaceOf(context, params)
    model.workspaceRename(context.model, { workspaceId, label: str(params, 'label') })
    return { type: 'workspace_info', workspace: workspaceInfo(context, workspaceId) }
  },
  'workspace.move': (context, params) => {
    model.workspaceMove(context.model, { workspaceId: workspaceOf(context, params), insertIndex: int(params, 'insert_index') })
    return METHODS['workspace.list']!(context, {}, '') as Result
  },
  'workspace.move_block': (context, params) => sessionApi.workspaceMoveBlock(context, params),
  'workspace.close': (context, params) => {
    model.workspaceClose(context.model, { workspaceId: workspaceOf(context, params) })
    return { type: 'ok' }
  },

  // ---- tabs
  'tab.list': (context, params) => {
    const s = snap(context)
    const filter = optStr(params, 'workspace_id')
    const workspaces = filter === undefined ? s.workspaces() : [s.workspace(workspaceOf(context, params))!]
    return { type: 'tab_list', tabs: workspaces.flatMap((w) => s.tabsOf(w.workspaceId).map((t) => s.tabInfo(t))) }
  },
  'tab.get': (context, params) => ({ type: 'tab_info', tab: tabInfo(context, tabOf(context, params)) }),
  'tab.create': (context, params) => {
    const state = context.model.runtime.snapshot()
    const workspaceId = optStr(params, 'workspace_id') === undefined ? state.activeWorkspaceId : workspaceOf(context, params)
    if (workspaceId === null) throw new RequestError('workspace_not_found', 'no active workspace')
    const created = model.tabCreate(context.model, defined({
      workspaceId,
      cwd: optStr(params, 'cwd'),
      label: optStr(params, 'label'),
      focus: optBool(params, 'focus') ?? false,
      env: optEnv(params)
    }))
    const tabId = created.tabId as string
    return { type: 'tab_created', tab: tabInfo(context, tabId), root_pane: paneInfo(context, created.paneId ?? rootPaneOf(context, tabId)) }
  },
  'tab.focus': (context, params) => {
    const tabId = tabOf(context, params)
    model.tabFocus(context.model, { tabId })
    return { type: 'tab_info', tab: tabInfo(context, tabId) }
  },
  'tab.rename': (context, params) => {
    const tabId = tabOf(context, params)
    model.tabRename(context.model, { tabId, label: str(params, 'label') })
    return { type: 'tab_info', tab: tabInfo(context, tabId) }
  },
  'tab.move': (context, params) => {
    const tabId = tabOf(context, params)
    model.tabMove(context.model, { tabId, insertIndex: int(params, 'insert_index') })
    const workspaceId = snap(context).tab(tabId)?.workspaceId as string
    return METHODS['tab.list']!(context, { workspace_id: publicWorkspaceId(workspaceId) }, '') as Result
  },
  'tab.close': (context, params) => {
    model.tabClose(context.model, { tabId: tabOf(context, params) })
    return { type: 'ok' }
  },

  // ---- panes
  'pane.list': (context, params) => {
    const s = snap(context)
    const filter = optStr(params, 'workspace_id')
    const workspaces = filter === undefined ? s.workspaces() : [s.workspace(workspaceOf(context, params))!]
    return { type: 'pane_list', panes: workspaces.flatMap((w) => s.panesOf(w.workspaceId).map((p) => s.paneInfo(p))) }
  },
  'pane.get': (context, params) => ({ type: 'pane_info', pane: paneInfo(context, paneOf(context, params)) }),
  'pane.current': (context, params) => ({
    type: 'pane_current',
    pane: paneInfo(context, paneOf(context, params, 'caller_pane_id', true))
  }),
  'pane.focus': (context, params) => {
    const paneId = paneOf(context, params)
    model.paneFocus(context.model, { paneId })
    return { type: 'pane_info', pane: paneInfo(context, paneId) }
  },
  'pane.close': (context, params) => {
    model.paneClose(context.model, { paneId: paneOf(context, params) })
    return { type: 'ok' }
  },
  'pane.rename': (context, params) => {
    const paneId = paneOf(context, params)
    model.paneRename(context.model, defined({ paneId, label: optStr(params, 'label') ?? null }))
    return { type: 'pane_info', pane: paneInfo(context, paneId) }
  },
  'pane.split': (context, params) => {
    const direction = str(params, 'direction')
    if (direction !== 'right' && direction !== 'down') throw invalid('`direction` must be "right" or "down"')
    const created = model.paneSplit(context.model, defined({
      targetPaneId: optStr(params, 'target_pane_id') === undefined ? undefined : paneOf(context, params, 'target_pane_id'),
      direction,
      ratio: optNum(params, 'ratio'),
      cwd: optStr(params, 'cwd'),
      focus: optBool(params, 'focus') ?? false,
      env: optEnv(params)
    }))
    const paneId = created.paneId as string
    const rightClick = optStr(params, 'right_click')
    if (rightClick !== undefined) model.paneInputSet(context.model, { paneId, rightClick: rightClick === 'pane' ? 'pane' : 'app' })
    return { type: 'pane_info', pane: paneInfo(context, paneId) }
  },
  'pane.zoom': (context, params) => paneZoom(context, params),
  'pane.scroll': (context, params) => {
    const paneId = paneOf(context, params)
    model.paneScroll(context.model, { paneId, offsetFromBottom: int(params, 'offset_from_bottom') })
    return { type: 'pane_info', pane: paneInfo(context, paneId) }
  },
  'pane.input.set': (context, params) => {
    const rightClick = str(params, 'right_click')
    if (rightClick !== 'herdr' && rightClick !== 'pane') throw invalid('`right_click` must be "herdr" or "pane"')
    model.paneInputSet(context.model, { paneId: paneOf(context, params), rightClick: rightClick === 'pane' ? 'pane' : 'app' })
    return { type: 'ok' }
  },
  'pane.send_text': (context, params) => {
    session(context, paneOf(context, params)).writeText(str(params, 'text'))
    return { type: 'ok' }
  },
  'pane.send_keys': (context, params) => {
    const live = session(context, paneOf(context, params))
    live.write(encodeKeyCombos(keysOf(params), live.snapshot().keyboard ?? LEGACY_PROTOCOL))
    return { type: 'ok' }
  },
  'pane.send_input': (context, params) => {
    // herdr sends the text as one bracketed paste when the pane asked for bracketed
    // paste, then the keys; ours writes text then keys in one write, so nothing can
    // interleave between them.
    const live = session(context, paneOf(context, params))
    const text = optStr(params, 'text') ?? ''
    const keys = params['keys'] === undefined ? [] : keysOf(params)
    live.write(Buffer.concat([Buffer.from(text, 'utf8'), encodeKeyCombos(keys, live.snapshot().keyboard ?? LEGACY_PROTOCOL)]))
    return { type: 'ok' }
  },
  'pane.read': (context, params) => readPane(context, params),

  // ---- layout and geometry (herdr's `src/app/api/panes.rs`, `layouts.rs`)
  'pane.layout': (context, params) => {
    const { tab } = paneAndTab(context, paneOf(context, params, 'pane_id', true))
    return { type: 'pane_layout', layout: layoutSnapshot(tab, area(context, tab)) }
  },
  'pane.neighbor': (context, params) => {
    const direction = directionOf(params)
    const { paneId, tab } = paneAndTab(context, paneOf(context, params, 'pane_id', true))
    const target = neighborOf(context, tab, paneId, direction)
    return {
      type: 'pane_neighbor',
      neighbor: defined({
        pane_id: publicPaneId(tab.workspaceId, paneId),
        direction,
        neighbor_pane_id: target === null ? undefined : publicPaneId(tab.workspaceId, target),
        layout: layoutSnapshot(tab, area(context, tab))
      })
    }
  },
  'pane.edges': (context, params) => {
    const { paneId, tab } = paneAndTab(context, paneOf(context, params, 'pane_id', true))
    const box = area(context, tab)
    const rect = placementOf(coreNode(tab.layout), paneId, box)
    if (rect === null) throw new RequestError('pane_not_found', `pane ${publicPaneId(tab.workspaceId, paneId)} not found`)
    return {
      type: 'pane_edges',
      edges: {
        pane_id: publicPaneId(tab.workspaceId, paneId),
        left: rect.x <= box.x,
        right: rect.x + rect.width >= box.x + box.width,
        up: rect.y <= box.y,
        down: rect.y + rect.height >= box.y + box.height,
        layout: layoutSnapshot(tab, box)
      }
    }
  },
  'pane.focus_direction': (context, params) => {
    const direction = directionOf(params)
    const { paneId, tab } = paneAndTab(context, paneOf(context, params, 'pane_id', true))
    const target = neighborOf(context, tab, paneId, direction)
    if (target !== null) model.paneFocus(context.model, { paneId: target })
    const after = freshTab(context, tab.tabId)
    return {
      type: 'pane_focus_direction',
      focus: defined({
        changed: target !== null,
        reason: target === null ? 'no_neighbor' : undefined,
        source_pane_id: publicPaneId(tab.workspaceId, paneId),
        focused_pane_id: publicPaneId(after.workspaceId, after.focusedPaneId),
        layout: layoutSnapshot(after, area(context, after))
      })
    }
  },
  'pane.resize': (context, params) => {
    const direction = directionOf(params)
    const { paneId, tab } = paneAndTab(context, paneOf(context, params, 'pane_id', true))
    // herdr: a non-finite or absent amount is 0.05; the sign is dropped; at most 0.5.
    const raw = params['amount']
    const amount = Math.min(0.5, Math.abs(typeof raw === 'number' && Number.isFinite(raw) ? raw : 0.05))
    const box = area(context, tab)
    const changed = model.paneResize(context.model, { paneId, direction, amount, viewport: { cols: box.width, rows: box.height } }).changed
    const after = freshTab(context, tab.tabId)
    const layout = layoutSnapshot(after, area(context, after))
    return {
      type: 'pane_resize',
      resize: defined({
        changed,
        reason: changed ? undefined : 'unchanged',
        pane_id: publicPaneId(tab.workspaceId, paneId),
        focused_pane_id: layout.focused_pane_id,
        layout
      })
    }
  },
  'pane.swap': (context, params) => paneSwap(context, params),
  'pane.move': (context, params) => paneMove(context, params),
  'pane.process_info': async (context, params) => {
    const { paneId, tab } = paneAndTab(context, paneOf(context, params, 'pane_id', true))
    const live = anySession(context, paneId)
    return { type: 'pane_process_info', process_info: await processInfo(publicPaneId(tab.workspaceId, paneId), live.pid) }
  },
  'pane.clear': async (context, params) => {
    const paneId = paneOf(context, params)
    await anySession(context, paneId).clear()
    // The history the pane was scrolled into is gone.
    const pane = context.model.runtime.state.panes.get(paneId)
    if (pane !== undefined && pane.scrollOffset > 0) model.paneScroll(context.model, { paneId, offsetFromBottom: 0 })
    return { type: 'ok' }
  },
  'pane.edit_scrollback': (context, params) => {
    const paneId = paneOf(context, params)
    if (context.model.runtime.state.focusedPaneId !== paneId) throw new RequestError('stale_pane_target', 'pane is no longer focused')
    try {
      // herdr opens `${EDITOR:-vi}` on a temp file of the scrollback in its popup and
      // removes the file when the editor exits.
      const written = model.paneEditScrollback(context.model, { paneId })
      const script = `scrollback_file=${shellQuote(written.path)}; eval "\${EDITOR:-vi} \\"\\$scrollback_file\\""; status=$?; rm -f "$scrollback_file"; exit $status`
      context.model.runtime.openPopup({ command: '/bin/sh', args: ['-c', script], title: 'scrollback' })
    } catch (error) {
      throw new RequestError('scrollback_editor_failed', error instanceof Error ? error.message : String(error))
    }
    return { type: 'ok' }
  },
  'pane.selection.read': (context, params) => {
    const paneId = paneOf(context, params)
    checkRevision(context, paneId, params)
    // herdr's selection is inclusive at both ends (`Selection::absolute_range`); ours
    // excludes the cursor cell, so the later point moves one cell on.
    const [start, end] = [point(params, 'anchor'), point(params, 'cursor')].sort((a, b) => a.row - b.row || a.col - b.col) as [{ row: number; col: number }, { row: number; col: number }]
    const { text } = model.paneSelectionRead(context.model, { paneId, anchor: start, cursor: { row: end.row, col: end.col + 1 } })
    return { type: 'pane_selection', pane_id: str(params, 'pane_id'), text }
  },
  'pane.copy_motion': (context, params) => {
    const paneId = paneOf(context, params)
    const live = checkRevision(context, paneId, params)
    const motion = str(params, 'motion')
    if (!COPY_MOTIONS.includes(motion)) throw invalid(`unknown variant \`${motion}\``)
    const { cursor } = model.paneCopyMotion(context.model, { paneId, cursor: point(params, 'cursor'), motion })
    return { type: 'pane_copy_motion', pane_id: str(params, 'pane_id'), cursor, content_revision: live.sequence }
  },
  'pane.copy_search': (context, params) => copySearch(context, params),
  'pane.link.resolve': (context, params) => {
    const { range } = linkUnder(context, params, 'resolution')
    const row = int(params, 'viewport_row')
    return {
      type: 'pane_link_resolved',
      regions: range === null ? [] : [{ row, start_col: range.start.col, end_col: Math.max(range.start.col, range.end.col - 1) }]
    }
  },
  'pane.link.activate': (context, params) => {
    // herdr hands the URL to a plugin `[[link_handlers]]` entry and reports whether one
    // took it; there are no plugin link handlers yet (phase 20), so none ever does, and
    // the caller opens the URL, as herdr's client does when `handled` is false.
    const { url } = linkUnder(context, params, 'activation')
    return defined({ type: 'pane_link_activated', url: url ?? undefined, handled: false })
  },

  'layout.export': (context, params) => {
    const tab = layoutTarget(context, params)
    return { type: 'layout_export', layout: layoutDescription(context.model, tab) }
  },
  'layout.set_split_ratio': (context, params) => {
    const ratio = params['ratio']
    if (typeof ratio !== 'number' || !Number.isFinite(ratio)) throw new RequestError('invalid_ratio', 'ratio must be finite')
    const path = params['path']
    if (!Array.isArray(path) || path.some((step) => typeof step !== 'boolean')) throw invalid('`path` must be an array of booleans')
    const tab = layoutTarget(context, params)
    try {
      model.layoutSetSplitRatio(context.model, { tabId: tab.tabId, path, ratio })
    } catch {
      throw new RequestError('split_not_found', 'split path not found')
    }
    return { type: 'layout_split_ratio_set', layout: layoutDescription(context.model, freshTab(context, tab.tabId)) }
  },
  'layout.apply': (context, params) => layoutApply(context, params),

  // ---- agents (herdr's `src/app/api/agents.rs`, `agent_view.rs`; see `agent-api.ts`)
  'agent.list': (context) => agentApi.agentList(context),
  'agent.get': (context, params) => agentApi.agentGet(context, params),
  'agent.read': (context, params) => agentApi.agentRead(context, params),
  'agent.explain': (context, params) => agentApi.agentExplain(context, params),
  'agent.send_keys': (context, params) => agentApi.agentSendKeys(context, params),
  'agent.rename': (context, params) => agentApi.agentRename(context, params),
  'agent.focus': (context, params) => agentApi.agentFocus(context, params),
  'agent.start': (context, params) => agentApi.agentStart(context, params),
  'agent.view.set': (context, params) => agentApi.agentViewSet(context, params),
  'agent.view.clear': (context, params) => agentApi.agentViewClear(context, params),

  // ---- reports from agent integrations and plugins
  'pane.report_agent': (context, params) => agentApi.paneReportAgent(context, params),
  'pane.report_agent_session': (context, params) => agentApi.paneReportAgentSession(context, params),
  'pane.report_metadata': (context, params) => agentApi.paneReportMetadata(context, params),
  'pane.release_agent': (context, params) => agentApi.paneReleaseAgent(context, params),
  'pane.clear_agent_authority': (context, params) => agentApi.paneClearAgentAuthority(context, params),
  'workspace.report_metadata': (context, params) => agentApi.workspaceReportMetadata(context, params)
}

/**
 * herdr's `handle_pane_zoom` / `apply_pane_zoom`: focus the pane, then zoom. A tab of
 * one pane is `single_pane`; `on` when zoomed and `off` when not are no-ops with a
 * reason. Answers `PaneZoomResult` with the tab's layout.
 */
function paneZoom(context: HerdrContext, params: Params): Result {
  const paneId = paneOf(context, params, 'pane_id', true)
  const mode = optStr(params, 'mode') ?? 'toggle'
  if (mode !== 'toggle' && mode !== 'on' && mode !== 'off') throw invalid('`mode` must be toggle, on or off')
  const { tab } = paneAndTab(context, paneId)
  const focusedBefore = context.model.runtime.state.focusedPaneId
  const tabFocusBefore = tab.focusedPaneId
  model.paneFocus(context.model, { paneId })
  const focusChanged = focusedBefore !== context.model.runtime.state.focusedPaneId || tabFocusBefore !== paneId
  const current = freshTab(context, tab.tabId)
  let reason: string | undefined
  if (panesOfTab(current) <= 1) reason = 'single_pane'
  else if (mode === 'on' && current.zoomed) reason = 'already_zoomed'
  else if (mode === 'off' && !current.zoomed) reason = 'already_unzoomed'
  let zoomChanged = false
  if (reason === undefined) {
    const desired = mode === 'toggle' ? !current.zoomed : mode === 'on'
    zoomChanged = model.paneZoom(context.model, { paneId, mode: desired ? 'on' : 'off' }).changed
  }
  const after = freshTab(context, tab.tabId)
  const layout = layoutSnapshot(after, area(context, after))
  return {
    type: 'pane_zoom',
    zoom: defined({
      changed: zoomChanged || focusChanged,
      zoom_changed: zoomChanged,
      focus_changed: focusChanged,
      reason,
      pane_id: publicPaneId(after.workspaceId, paneId),
      focused_pane_id: layout.focused_pane_id,
      zoomed: after.zoomed,
      layout
    })
  }
}

function panesOfTab(tab: TabRecord): number {
  const count = (node: TabRecord['layout']): number => (node.type === 'pane' ? 1 : count(node.first) + count(node.second))
  return count(tab.layout)
}

function keysOf(params: Params): string[] {
  const keys = params['keys']
  if (!Array.isArray(keys) || keys.some((key) => typeof key !== 'string')) throw invalid('`keys` must be an array of strings')
  return keys as string[]
}

/**
 * `pane.read`: herdr's four sources and line limits (`src/app/api_helpers.rs`
 * `read_terminal_snapshot`): at most 1000 lines, `recent` defaults to 80.
 *
 * Divergences, named: `recent_unwrapped` reads the same rows as `recent` (we do not keep
 * soft-wrap provenance yet), and `format: ansi` answers plain text.
 */
export function readPane(context: HerdrContext, params: Params): Result {
  const paneId = paneOf(context, params)
  const source = str(params, 'source')
  if (!['visible', 'recent', 'recent_unwrapped', 'detection'].includes(source)) throw invalid(`unknown source ${source}`)
  const limit = optNum(params, 'lines')
  const cap = limit === undefined ? undefined : Math.min(1000, Math.max(0, Math.floor(limit)))
  const pane = context.model.runtime.state.panes.get(paneId)
  const live = pane?.sessionId === null || pane?.sessionId === undefined ? undefined : context.model.sessions.get(pane.sessionId)
  let lines: string[] = []
  if (live !== undefined) {
    if (source === 'detection') lines = live.detectionScreen().split('\n')
    else if (source === 'visible') lines = snapshotToText(live.snapshot()).split('\n')
    else lines = live.textLines()
  }
  while (lines.length > 0 && (lines[lines.length - 1] ?? '').trimEnd().length === 0) lines.pop()
  const keep = source === 'recent' || source === 'recent_unwrapped' ? (cap ?? 80) : cap
  const truncated = keep !== undefined && lines.length > keep
  if (keep !== undefined) lines = lines.slice(Math.max(0, lines.length - keep))
  const info = paneInfo(context, paneId)
  return {
    type: 'pane_read',
    read: {
      pane_id: info.pane_id,
      workspace_id: info.workspace_id,
      tab_id: info.tab_id,
      source,
      format: 'text',
      text: lines.join('\n'),
      revision: live?.sequence ?? 0,
      truncated
    }
  }
}

// ---- layout and geometry helpers --------------------------------------------------

const DIRECTIONS: readonly PaneDirection[] = ['left', 'right', 'up', 'down']
const COPY_MOTIONS: readonly string[] = [
  'line_end', 'first_non_blank', 'next_word_start', 'previous_word_start', 'next_word_end',
  'next_big_word_start', 'previous_big_word_start', 'next_big_word_end', 'previous_paragraph', 'next_paragraph'
]

function directionOf(params: Params, key = 'direction'): PaneDirection {
  const value = str(params, key)
  if (!(DIRECTIONS as readonly string[]).includes(value)) throw invalid(`unknown variant \`${value}\`, expected one of left, right, up, down`)
  return value as PaneDirection
}

function area(context: HerdrContext, tab: TabRecord): Rect {
  return areaOf(context.model)(tab)
}

/** A pane and the tab it is laid out in; `pane_not_found` for a pane in no layout. */
function paneAndTab(context: HerdrContext, paneId: string): { paneId: string; tab: TabRecord } {
  const tab = snap(context).tabFor(paneId)
  if (tab === undefined) throw new RequestError('pane_not_found', `pane ${paneId} not found`)
  return { paneId, tab }
}

/** The tab as it is now, after a mutation. */
function freshTab(context: HerdrContext, tabId: string): TabRecord {
  const tab = snap(context).tab(tabId)
  if (tab === undefined) throw new RequestError('pane_layout_unavailable', 'pane layout unavailable')
  return tab
}

/** herdr's `directional_pane_target`: geometric, zoomed or not. */
function neighborOf(context: HerdrContext, tab: TabRecord, paneId: string, direction: PaneDirection): string | null {
  return neighbor(coreNode(tab.layout), paneId, direction, area(context, tab))
}

/** A pane's terminal, running or exited; `pane_not_found` when it never had one. */
function anySession(context: HerdrContext, paneId: string) {
  const pane = context.model.runtime.state.panes.get(paneId)
  const live = pane?.sessionId === null || pane?.sessionId === undefined ? undefined : context.model.sessions.get(pane.sessionId)
  if (live === undefined) throw new RequestError('pane_not_found', `pane ${paneId} not found`)
  return live
}

function point(params: Params, key: string): { row: number; col: number } {
  const value = params[key]
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid(`missing field \`${key}\``)
  const row = (value as Params)['row']
  const col = (value as Params)['col']
  if (typeof row !== 'number' || typeof col !== 'number' || !Number.isInteger(row) || !Number.isInteger(col) || row < 0 || col < 0) {
    throw invalid(`\`${key}\` must have non-negative integer \`row\` and \`col\``)
  }
  return { row, col }
}

/**
 * herdr's `content_revision` guard: a caller that read the pane at one revision is
 * refused (`stale_content`) once the content has moved on. Ours is the session's
 * `sequence`, bytes read plus local edits.
 */
function checkRevision(context: HerdrContext, paneId: string, params: Params, required = false) {
  const live = anySession(context, paneId)
  const expected = required ? int(params, 'content_revision') : optNum(params, 'content_revision')
  if (expected !== undefined && expected !== live.sequence) throw new RequestError('stale_content', 'pane content changed')
  return live
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`
}

/** herdr's `handle_pane_swap`: by direction from a pane, or two named panes. */
function paneSwap(context: HerdrContext, params: Params): Result {
  const directional = params['direction'] !== undefined && params['direction'] !== null
  const rawSource = optStr(params, 'source_pane_id')
  const rawTarget = optStr(params, 'target_pane_id')
  const explicit = rawSource !== undefined || rawTarget !== undefined
  if (directional === explicit) {
    throw new RequestError('invalid_pane_swap', 'provide either direction with optional pane_id, or source_pane_id and target_pane_id')
  }
  const state = context.model.runtime.snapshot()
  const s = snap(context)
  const located = (raw: string | undefined): { paneId: string; tab: TabRecord } | undefined => {
    if (raw === undefined) return undefined
    try {
      const paneId = resolvePaneId(state, raw)
      const tab = s.tabFor(paneId)
      return tab === undefined ? undefined : { paneId, tab }
    } catch {
      return undefined
    }
  }

  let tab: TabRecord
  let sourceId: string
  let targetId: string | undefined
  let reason: string | undefined
  if (directional) {
    let source
    try {
      source = paneAndTab(context, paneOf(context, params, 'pane_id', true))
    } catch {
      throw new RequestError('pane_not_found', 'source pane not found')
    }
    tab = source.tab
    sourceId = source.paneId
    targetId = neighborOf(context, tab, sourceId, directionOf(params)) ?? undefined
    if (targetId === undefined) reason = 'no_neighbor'
  } else {
    const source = located(rawSource)
    const target = located(rawTarget)
    const activeTabId = s.activeTabId()
    const context_ = source?.tab ?? target?.tab ?? (activeTabId === null ? undefined : s.tab(activeTabId))
    if (context_ === undefined) throw new RequestError('pane_layout_unavailable', 'pane layout unavailable')
    tab = context_
    sourceId = source?.paneId ?? tab.focusedPaneId
    targetId = target?.paneId
    if (source === undefined || target === undefined) reason = 'not_found'
    else if (source.paneId === target.paneId) reason = 'same_pane'
    else if (source.tab.tabId !== target.tab.tabId) reason = 'cross_tab'
  }

  let changed = false
  if (reason === undefined && targetId !== undefined) {
    changed = model.paneSwap(context.model, { sourcePaneId: sourceId, targetPaneId: targetId }).changed
    // herdr switches to the tab the swap happened in; focus stays on the source pane.
    if (changed) model.paneFocus(context.model, { paneId: sourceId })
  }
  const publicOf = (raw: string | undefined, fallback: string | undefined): string | undefined => {
    if (raw === undefined) return fallback
    const found = located(raw)
    return found === undefined ? raw : publicPaneId(found.tab.workspaceId, found.paneId)
  }
  const after = freshTab(context, tab.tabId)
  const layout = layoutSnapshot(after, area(context, after))
  return {
    type: 'pane_swap',
    swap: defined({
      changed,
      reason,
      source_pane_id: publicOf(rawSource, publicPaneId(tab.workspaceId, sourceId)) as string,
      target_pane_id: publicOf(rawTarget, targetId === undefined ? undefined : publicPaneId(tab.workspaceId, targetId)),
      focused_pane_id: layout.focused_pane_id,
      layout
    })
  }
}

/** herdr's `handle_pane_move`. Unchanged moves (same tab, a zoomed tab) answer `changed: false`. */
function paneMove(context: HerdrContext, params: Params): Result {
  const state = context.model.runtime.snapshot()
  let paneId: string
  let source: TabRecord
  try {
    ;({ paneId, tab: source } = paneAndTab(context, resolvePaneId(state, str(params, 'pane_id'))))
  } catch (error) {
    if (error instanceof RequestError && error.code === 'invalid_request') throw error
    throw new RequestError('pane_not_found', 'source pane not found')
  }
  const focus = optBool(params, 'focus') ?? false
  const destinationRaw = params['destination']
  if (typeof destinationRaw !== 'object' || destinationRaw === null || Array.isArray(destinationRaw)) throw invalid('missing field `destination`')
  const destination = destinationRaw as Params
  const previous = {
    previous_pane_id: publicPaneId(source.workspaceId, paneId),
    previous_workspace_id: publicWorkspaceId(source.workspaceId),
    previous_tab_id: publicTabId(source.workspaceId, source.tabId)
  }
  const unchanged = (reason: string, sourceTab: TabRecord | undefined, targetTab: TabRecord): Result => {
    const target = layoutSnapshot(targetTab, area(context, targetTab))
    return {
      type: 'pane_move',
      move_result: defined({
        changed: false,
        reason,
        ...previous,
        pane: paneInfo(context, paneId),
        source_layout: sourceTab === undefined ? undefined : layoutSnapshot(sourceTab, area(context, sourceTab)),
        target_layout: target,
        focused_pane_id: target.focused_pane_id
      })
    }
  }
  if (source.zoomed) return unchanged('zoomed_tab', source, source)

  let core: Record<string, unknown>
  const kind = destination['type']
  if (kind === 'tab') {
    const rawTab = str(destination, 'tab_id')
    let tabId: string
    try {
      tabId = resolveTabId(state, rawTab)
    } catch {
      throw new RequestError('tab_not_found', `tab ${rawTab} not found`)
    }
    const target = snap(context).tab(tabId) as TabRecord
    if (tabId === source.tabId) return unchanged('same_tab', source, source)
    if (target.zoomed) return unchanged('zoomed_tab', source, target)
    const split = str(destination, 'split')
    if (split !== 'right' && split !== 'down') throw invalid('`split` must be "right" or "down"')
    const rawTarget = optStr(destination, 'target_pane_id')
    let targetPaneId: string | undefined
    if (rawTarget !== undefined) {
      try {
        targetPaneId = resolvePaneId(state, rawTarget)
      } catch {
        throw new RequestError('target_pane_not_found', `target pane ${rawTarget} not found`)
      }
      if (snap(context).tabFor(targetPaneId)?.tabId !== tabId) {
        throw new RequestError('target_pane_not_found', `target pane ${rawTarget} is not in tab ${rawTab}`)
      }
    }
    const ratio = optNum(destination, 'ratio')
    core = defined({ type: 'tab', tabId, targetPaneId, split, ratio })
  } else if (kind === 'new_tab') {
    const rawWorkspace = optStr(destination, 'workspace_id')
    let workspaceId: string | undefined
    if (rawWorkspace !== undefined) {
      try {
        workspaceId = resolveWorkspaceId(state, rawWorkspace)
      } catch {
        throw new RequestError('workspace_not_found', `workspace ${rawWorkspace} not found`)
      }
    }
    core = defined({ type: 'new_tab', workspaceId, label: optStr(destination, 'label') })
  } else if (kind === 'new_workspace') {
    core = defined({ type: 'new_workspace', label: optStr(destination, 'label'), tabLabel: optStr(destination, 'tab_label') })
  } else {
    throw invalid('`destination.type` must be tab, new_tab or new_workspace')
  }

  let moved
  try {
    moved = model.paneMove(context.model, { paneId, destination: core, focus })
  } catch (error) {
    throw new RequestError('pane_move_failed', error instanceof Error ? error.message : String(error))
  }
  const s = snap(context)
  const targetTab = s.tab(moved.tabId as string) as TabRecord
  const sourceGone = s.workspace(source.workspaceId) === undefined
  const sourceTab = sourceGone ? undefined : s.tab(source.tabId)
  const target = layoutSnapshot(targetTab, area(context, targetTab))
  return {
    type: 'pane_move',
    move_result: defined({
      changed: true,
      ...previous,
      pane: paneInfo(context, paneId),
      source_layout: sourceTab === undefined ? undefined : layoutSnapshot(sourceTab, area(context, sourceTab)),
      target_layout: target,
      created_workspace: kind === 'new_workspace' ? workspaceInfo(context, targetTab.workspaceId) : undefined,
      created_tab: kind === 'tab' ? undefined : tabInfo(context, targetTab.tabId),
      closed_workspace_id: sourceGone ? previous.previous_workspace_id : undefined,
      closed_tab_id: s.tab(source.tabId) === undefined ? previous.previous_tab_id : undefined,
      focused_pane_id: target.focused_pane_id
    })
  }
}

/**
 * herdr's `handle_pane_copy_search` / `search_window`: every match of the query in
 * reading order (smart case: case-sensitive only when the query has an uppercase
 * letter), the one after the cursor (or before it, backward) as `current`, wrapping,
 * and at most 1024 matches returned around it with the exact `total`.
 *
 * Divergence: rows are searched one at a time, so a match across a soft wrap is not
 * found; herdr searches unwrapped logical lines. Columns are string offsets, which are
 * cells for anything but wide characters.
 */
function copySearch(context: HerdrContext, params: Params): Result {
  const paneId = paneOf(context, params)
  const query = typeof params['query'] === 'string' ? params['query'] : (() => { throw invalid('missing field `query`') })()
  const direction = str(params, 'direction')
  if (direction !== 'forward' && direction !== 'backward') throw invalid('`direction` must be forward or backward')
  const cursor = point(params, 'cursor')
  if (Buffer.byteLength(query, 'utf8') > 4096) throw new RequestError('query_too_large', 'copy search query is too large')
  const live = checkRevision(context, paneId, params, true)
  const previousRaw = params['previous']
  const previous = previousRaw === undefined || previousRaw === null ? undefined : { start: point(previousRaw as Params, 'start'), end: point(previousRaw as Params, 'end') }

  type Point = { row: number; col: number }
  const compare = (a: Point, b: Point): number => a.row - b.row || a.col - b.col
  const matches: { start: Point; end: Point }[] = []
  if (query.length > 0) {
    const caseSensitive = /\p{Lu}/u.test(query)
    const needle = caseSensitive ? query : query.toLowerCase()
    live.textLines().forEach((line, row) => {
      const hay = caseSensitive ? line : line.toLowerCase()
      for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) {
        matches.push({ start: { row, col: at }, end: { row, col: at + needle.length - 1 } })
      }
    })
  }
  const total = matches.length
  const info = { type: 'pane_copy_search', pane_id: str(params, 'pane_id'), content_revision: live.sequence }
  if (total === 0) return { ...info, matches: [], total: 0 }
  const origin = direction === 'forward' ? (previous?.end ?? cursor) : (previous?.start ?? cursor)
  let target = -1
  matches.forEach((match, index) => {
    if (direction === 'forward' && target === -1 && compare(match.start, origin) > 0) target = index
    if (direction === 'backward' && compare(match.end, origin) < 0) target = index
  })
  if (target === -1) target = direction === 'forward' ? 0 : total - 1
  const retained = Math.min(1024, total)
  const start = Math.min(Math.max(0, target - Math.floor(retained / 2)), total - retained)
  return { ...info, matches: matches.slice(start, start + retained), total, current: target - start, current_global: target }
}

/**
 * herdr's `read_checked_pane_link`: the pane must be on screen, and the viewport and
 * content must be what the caller saw (`offset_from_bottom`, `content_revision`).
 *
 * Divergence: links are found in the text (a known scheme, then non-space), not from
 * OSC 8 hyperlinks, and a link is matched on one row, not across a soft wrap.
 */
function linkUnder(context: HerdrContext, params: Params, operation: string): { url: string | null; range: { start: { col: number }; end: { col: number } } | null } {
  const paneId = paneOf(context, params)
  const viewportRow = int(params, 'viewport_row')
  const col = int(params, 'col')
  const s = snap(context)
  const tab = s.tabFor(paneId)
  const visible = tab !== undefined && s.activeTabId() === tab.tabId && (!tab.zoomed || tab.focusedPaneId === paneId)
  if (!visible) throw new RequestError('stale_target', 'pane is no longer visible')
  const pane = context.model.runtime.state.panes.get(paneId)
  const live = pane?.sessionId === null || pane?.sessionId === undefined ? undefined : context.model.sessions.get(pane.sessionId)
  if (pane === undefined || live === undefined) throw new RequestError('pane_not_found', 'pane runtime not found')
  const offset = optNum(params, 'offset_from_bottom')
  if (offset !== undefined && offset !== pane.scrollOffset) throw new RequestError('stale_content', `pane viewport changed before link ${operation}`)
  const revision = optNum(params, 'content_revision')
  if (revision !== undefined && revision !== live.sequence) throw new RequestError('stale_content', `pane content changed before link ${operation}`)
  return model.paneLinkActivate(context.model, { paneId, viewportRow, col })
}

/** herdr's `resolve_layout_export_target`: a tab, a pane's tab, or the active tab. */
function layoutTarget(context: HerdrContext, params: Params): TabRecord {
  const rawTab = optStr(params, 'tab_id')
  const rawPane = optStr(params, 'pane_id')
  const missing = new RequestError('layout_not_found', 'layout target not found')
  if (rawTab !== undefined && rawPane !== undefined) throw missing
  const state = context.model.runtime.snapshot()
  const s = snap(context)
  try {
    if (rawTab !== undefined) return s.tab(resolveTabId(state, rawTab)) as TabRecord
    if (rawPane !== undefined) {
      const tab = s.tabFor(resolvePaneId(state, rawPane))
      if (tab !== undefined) return tab
      throw missing
    }
  } catch {
    throw missing
  }
  const active = s.activeTabId()
  const tab = active === null ? undefined : s.tab(active)
  if (tab === undefined) throw missing
  return tab
}

// ---- layout.apply -----------------------------------------------------------------

const MAX_LAYOUT_PANES = 24
const MAX_LAYOUT_DEPTH = 16

interface LayoutLeaf { label?: string; cwd?: string; command?: string[]; env?: Record<string, string> }
type LayoutInput =
  | ({ type: 'pane' } & LayoutLeaf)
  | { type: 'split'; direction: 'right' | 'down'; ratio: number; first: LayoutInput; second: LayoutInput }

/** herdr's `validate_layout_tree`, plus the shape checks serde does for herdr. */
function parseLayout(node: unknown, depth: number, count: { panes: number }): LayoutInput {
  if (depth > MAX_LAYOUT_DEPTH) throw new RequestError('invalid_layout', `layout depth is ${depth}; maximum is ${MAX_LAYOUT_DEPTH}`)
  if (typeof node !== 'object' || node === null || Array.isArray(node)) throw invalid('layout node must be an object')
  const raw = node as Params
  if (raw['type'] === 'pane') {
    count.panes += 1
    if (count.panes > MAX_LAYOUT_PANES) throw new RequestError('invalid_layout', `layout has more than ${MAX_LAYOUT_PANES} panes`)
    const command = raw['command']
    if (command !== undefined && command !== null) {
      if (!Array.isArray(command) || command.some((part) => typeof part !== 'string')) throw invalid('`command` must be an array of strings')
      if (command.length === 0) throw new RequestError('invalid_layout', 'pane command must not be empty')
    }
    const env = optEnv(raw)
    for (const [key, value] of Object.entries(env ?? {})) {
      if (key.length === 0) throw new RequestError('invalid_layout', 'env key must not be empty')
      if (key.includes('=')) throw new RequestError('invalid_layout', `env key ${key} must not contain '='`)
      if (key.includes('\0') || value.includes('\0')) throw new RequestError('invalid_layout', 'env must not contain NUL bytes')
    }
    return defined({
      type: 'pane' as const,
      label: optStr(raw, 'label'),
      cwd: optStr(raw, 'cwd'),
      command: command === undefined || command === null ? undefined : (command as string[]),
      env
    }) as LayoutInput
  }
  if (raw['type'] === 'split') {
    const direction = str(raw, 'direction')
    if (direction !== 'right' && direction !== 'down') throw invalid('`direction` must be "right" or "down"')
    const ratio = raw['ratio']
    if (typeof ratio !== 'number') throw invalid('missing field `ratio`')
    if (!Number.isFinite(ratio)) throw new RequestError('invalid_layout', 'split ratio must be finite')
    return {
      type: 'split',
      direction,
      ratio,
      first: parseLayout(raw['first'], depth + 1, count),
      second: parseLayout(raw['second'], depth + 1, count)
    }
  }
  throw invalid('layout node `type` must be pane or split')
}

function firstLeaf(node: LayoutInput): LayoutLeaf {
  return node.type === 'pane' ? node : firstLeaf(node.first)
}

function launch(leaf: LayoutLeaf): Record<string, unknown> {
  return defined({
    cwd: leaf.cwd,
    env: leaf.env,
    command: leaf.command?.[0],
    args: leaf.command === undefined ? undefined : leaf.command.slice(1)
  })
}

/**
 * herdr's `handle_layout_apply`: build the tree as a new tab (the root leaf is the tab's
 * first pane, each split splits the pane its first half grows from), then, with
 * `tab_id`, close the tab it replaces. A failure part way closes the half-built tab.
 */
function layoutApply(context: HerdrContext, params: Params): Result {
  const state = context.model.runtime.snapshot()
  const s = snap(context)
  const rawTab = optStr(params, 'tab_id')
  const rawWorkspace = optStr(params, 'workspace_id')
  let replace: TabRecord | undefined
  if (rawTab !== undefined) {
    try {
      replace = s.tab(resolveTabId(state, rawTab))
    } catch {
      throw new RequestError('tab_not_found', `tab ${rawTab} not found`)
    }
  }
  if (replace !== undefined && rawWorkspace !== undefined) throw new RequestError('invalid_target', 'use either tab_id or workspace_id, not both')
  let workspaceId: string
  if (replace !== undefined) workspaceId = replace.workspaceId
  else if (rawWorkspace !== undefined) {
    try {
      workspaceId = resolveWorkspaceId(state, rawWorkspace)
    } catch {
      throw new RequestError('workspace_not_found', `workspace ${rawWorkspace} not found`)
    }
  } else if (state.activeWorkspaceId !== null) workspaceId = state.activeWorkspaceId
  else throw new RequestError('workspace_not_found', 'no active workspace')

  const root = parseLayout(params['root'], 1, { panes: 0 })
  const label = optStr(params, 'tab_label') ?? replace?.label ?? undefined
  const replaceWasActive = replace !== undefined && s.activeTabId() === replace.tabId
  const rootLeaf = firstLeaf(root)
  // Without a cwd, a replacement follows the replaced tab's focused pane.
  const followCwd = replace === undefined ? undefined : s.pane(replace.focusedPaneId)?.cwd
  const created = model.tabCreate(context.model, defined({
    workspaceId,
    label,
    focus: false,
    ...launch(rootLeaf),
    cwd: rootLeaf.cwd ?? (followCwd !== undefined && followCwd.length > 0 ? followCwd : undefined)
  }))
  const tabId = created.tabId as string
  const labelPane = (paneId: string, leaf: LayoutLeaf): void => {
    const text = leaf.label?.trim()
    if (text !== undefined && text.length > 0) model.paneRename(context.model, { paneId, label: text })
  }
  const build = (paneId: string, node: LayoutInput): void => {
    if (node.type === 'pane') return labelPane(paneId, node)
    const split = model.paneSplit(context.model, defined({
      targetPaneId: paneId,
      direction: node.direction,
      ratio: node.ratio,
      focus: false,
      ...launch(firstLeaf(node.second))
    }))
    build(paneId, node.first)
    build(split.paneId as string, node.second)
  }
  try {
    build(created.paneId as string, root)
  } catch (error) {
    try {
      model.tabClose(context.model, { tabId })
    } catch {
      // Already gone; nothing to roll back.
    }
    throw new RequestError('layout_apply_failed', error instanceof Error ? error.message : String(error))
  }
  if (replace !== undefined) model.tabClose(context.model, { tabId: replace.tabId })
  if (optBool(params, 'focus') === true || replaceWasActive) model.tabFocus(context.model, { tabId })
  return { type: 'layout_apply', layout: layoutDescription(context.model, freshTab(context, tabId)) }
}
