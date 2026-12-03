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
import { HERDR_COMPAT_PROTOCOL } from '@leap-chorus/protocol'
import * as model from '../rpc/session-model.js'
import { RequestError } from '../rpc/params.js'
import { snapshotToText } from '../snapshot.js'
import type { ModelContext } from '../rpc/session-model.js'
import { publicWorkspaceId, resolvePaneId, resolveTabId, resolveWorkspaceId } from './ids.js'
import { encodeKeyCombos } from './keys.js'
import { Snapshot } from './shapes.js'

export interface HerdrContext {
  readonly model: ModelContext
  /** herdr-ts's version, reported by `ping`. */
  readonly version: string
  stop(): void
  reloadConfig(): { ok: boolean; problems: readonly { message: string }[] }
}

type Params = Record<string, unknown>
type Result = { type: string } & Record<string, unknown>
type Handler = (context: HerdrContext, params: Params) => Result | Promise<Result>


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
  return new Snapshot(context.model.runtime.snapshot())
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
  ping: (context) => ({ type: 'pong', version: context.version, protocol: HERDR_COMPAT_PROTOCOL }),

  'server.stop': (context) => {
    // Answer first; the socket closes as the daemon stops.
    setImmediate(() => context.stop())
    return { type: 'ok' }
  },
  'server.reload_config': (context) => {
    const result = context.reloadConfig()
    return {
      type: 'config_reload',
      status: result.ok ? (result.problems.length === 0 ? 'applied' : 'applied_with_warnings') : 'failed',
      diagnostics: result.problems.map((problem) => problem.message)
    }
  },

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
    return METHODS['workspace.list']!(context, {}) as Result
  },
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
    return METHODS['tab.list']!(context, { workspace_id: publicWorkspaceId(workspaceId) }) as Result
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
  'pane.zoom': (context, params) => {
    const paneId = paneOf(context, params, 'pane_id', true)
    const mode = optStr(params, 'mode') ?? 'toggle'
    if (mode !== 'toggle' && mode !== 'on' && mode !== 'off') throw invalid('`mode` must be toggle, on or off')
    model.paneFocus(context.model, { paneId })
    model.paneZoom(context.model, { mode })
    const s = snap(context)
    const tab = s.tabFor(paneId)
    return { type: 'pane_zoom', zoom: { pane_id: s.paneInfo(s.pane(paneId)!).pane_id, zoomed: tab?.zoomed ?? false } }
  },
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
  'pane.read': (context, params) => readPane(context, params)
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
