/**
 * The 28 session-model methods.
 *
 * Each handler does three things and no more: read params, turn them into a `core`
 * action or a `core` query, and shape the answer. The model logic is in `core`, the
 * PTYs are in `SessionRuntime`, and the routing is in `socket.ts`. If a handler here
 * grows a branch about *what should happen*, that branch belongs in `actions.ts`.
 *
 * Method names are herdr's client-shell endpoint names
 * (`src/server/client_commands.rs`), so `SESSION_MODEL_METHODS` in the protocol package
 * can be checked against them and against
 * `tests/fixtures/endpoint-method-shapes-v1.json`.
 */

import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ErrorCodes,
  type MutationResult,
  type PaneCopyMotionResult,
  type PaneCopySearchResult,
  type PaneEditScrollbackResult,
  type PaneLinkActivateResult,
  type PaneSelectionReadResult,
  type StateGetResult,
  type WireLayoutNode
} from '@leap-chorus/protocol'
import {
  applyMotion,
  linkAt,
  readSelection,
  searchContent,
  type Action,
  type ActionResult,
  type CopyMotion,
  type PaneDirection,
  type PaneMoveDestination,
  type SplitDirection,
  type ZoomMode
} from '@leap-chorus/core'
import type { SessionRuntime } from '../runtime.js'
import type { SessionManager } from '../sessions.js'
import {
  RequestError,
  optionalBoolean,
  optionalEnum,
  optionalEnv,
  optionalNumber,
  optionalRange,
  optionalString,
  optionalStringArray,
  optionalViewport,
  requireBooleanPath,
  requireEnum,
  requireIndex,
  requireNumber,
  requirePoint,
  requireString,
  requireStringArray,
  type Params
} from './params.js'

const PANE_DIRECTIONS = ['left', 'right', 'up', 'down'] as const satisfies readonly PaneDirection[]
const SPLIT_DIRECTIONS = ['right', 'down'] as const satisfies readonly SplitDirection[]
const ZOOM_MODES = ['toggle', 'on', 'off'] as const satisfies readonly ZoomMode[]
const COPY_MOTIONS = [
  'line_end',
  'first_non_blank',
  'next_word_start',
  'previous_word_start',
  'next_word_end',
  'next_big_word_start',
  'previous_big_word_start',
  'next_big_word_end',
  'previous_paragraph',
  'next_paragraph'
] as const satisfies readonly CopyMotion[]

export interface ModelContext {
  readonly runtime: SessionRuntime
  readonly sessions: SessionManager
  /** herdr's worktree membership of a workspace, when the herdr front door is up. */
  readonly worktreeOf?: (workspaceId: string) => { readonly key: string; readonly linked: boolean } | null
}

/**
 * Turn an action result into the wire's `MutationResult`.
 *
 * A rejected action is an *error*, not a quiet `changed: false`: a caller that asked to
 * close a pane that does not exist has a bug, and hiding it behind a success would make
 * that bug show up three actions later as a missing pane.
 */
function mutation(result: ActionResult): MutationResult {
  if (!result.ok) throw new RequestError(ErrorCodes.actionRejected, result.error ?? 'action rejected')
  return {
    revision: result.revision,
    changed: result.changed,
    ...(result.created?.workspaceId === undefined ? {} : { workspaceId: result.created.workspaceId }),
    ...(result.created?.tabId === undefined ? {} : { tabId: result.created.tabId }),
    ...(result.created?.paneId === undefined ? {} : { paneId: result.created.paneId })
  }
}

function dispatch(context: ModelContext, action: Action): MutationResult {
  return mutation(context.runtime.dispatch(action))
}

/** Pane content as text, scrollback included. Errors when the pane has no session. */
function paneLines(context: ModelContext, paneId: string): string[] {
  const pane = context.runtime.state.panes.get(paneId)
  if (!pane) throw new RequestError(ErrorCodes.paneNotFound, `no pane ${paneId}`)
  if (pane.sessionId === null) return []
  const session = context.sessions.get(pane.sessionId)
  if (!session) return []
  return session.textLines()
}

export function stateGet(context: ModelContext): StateGetResult {
  const state = context.runtime.snapshot()
  const publicPaneIds: Record<string, string> = {}
  const walk = (node: WireLayoutNode, workspaceId: string): void => {
    if (node.type === 'pane') publicPaneIds[node.paneId] = context.runtime.publicIds.pane(workspaceId, node.paneId)
    else {
      walk(node.first, workspaceId)
      walk(node.second, workspaceId)
    }
  }
  for (const tab of state.tabs) walk(tab.layout, tab.workspaceId)
  const publicWorkspaceIds: Record<string, string> = {}
  const worktrees: Record<string, { key: string; linked: boolean }> = {}
  for (const workspace of state.workspaces) {
    publicWorkspaceIds[workspace.workspaceId] = context.runtime.publicIds.workspace(workspace.workspaceId)
    const membership = context.worktreeOf?.(workspace.workspaceId) ?? null
    if (membership !== null) worktrees[workspace.workspaceId] = { key: membership.key, linked: membership.linked }
  }
  return { state, publicPaneIds, publicWorkspaceIds, worktrees }
}

// ---------------------------------------------------------------------------
// Workspaces
// ---------------------------------------------------------------------------

export function workspaceCreate(context: ModelContext, params: Params): MutationResult {
  return dispatch(context, {
    type: 'workspace.create',
    ...maybe('cwd', optionalString(params, 'cwd')),
    ...maybe('label', optionalString(params, 'label')),
    ...maybe('focus', optionalBoolean(params, 'focus')),
    ...maybe('env', optionalEnv(params, 'env')),
    ...maybe('sourceWorkspaceId', optionalString(params, 'sourceWorkspaceId')),
    ...maybe('command', optionalString(params, 'command')),
    ...maybe('args', optionalStringArray(params, 'args'))
  })
}

export function workspaceClose(context: ModelContext, params: Params): MutationResult {
  return dispatch(context, { type: 'workspace.close', workspaceId: requireString(params, 'workspaceId') })
}

export function workspaceFocus(context: ModelContext, params: Params): MutationResult {
  return dispatch(context, { type: 'workspace.focus', workspaceId: requireString(params, 'workspaceId') })
}

export function workspaceRename(context: ModelContext, params: Params): MutationResult {
  return dispatch(context, {
    type: 'workspace.rename',
    workspaceId: requireString(params, 'workspaceId'),
    label: optionalString(params, 'label') ?? ''
  })
}

export function workspaceMove(context: ModelContext, params: Params): MutationResult {
  return dispatch(context, {
    type: 'workspace.move',
    workspaceId: requireString(params, 'workspaceId'),
    insertIndex: requireIndex(params, 'insertIndex')
  })
}

export function workspaceMoveBlock(context: ModelContext, params: Params): MutationResult {
  return dispatch(context, {
    type: 'workspace.move_block',
    workspaceIds: requireStringArray(params, 'workspaceIds'),
    ...maybe('beforeWorkspaceId', optionalString(params, 'beforeWorkspaceId'))
  })
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

export function tabCreate(context: ModelContext, params: Params): MutationResult {
  return dispatch(context, {
    type: 'tab.create',
    ...maybe('workspaceId', optionalString(params, 'workspaceId')),
    ...maybe('cwd', optionalString(params, 'cwd')),
    ...maybe('label', optionalString(params, 'label')),
    ...maybe('focus', optionalBoolean(params, 'focus')),
    ...maybe('env', optionalEnv(params, 'env')),
    ...maybe('command', optionalString(params, 'command')),
    ...maybe('args', optionalStringArray(params, 'args'))
  })
}

export function tabClose(context: ModelContext, params: Params): MutationResult {
  return dispatch(context, { type: 'tab.close', tabId: requireString(params, 'tabId') })
}

export function tabFocus(context: ModelContext, params: Params): MutationResult {
  return dispatch(context, { type: 'tab.focus', tabId: requireString(params, 'tabId') })
}

export function tabRename(context: ModelContext, params: Params): MutationResult {
  return dispatch(context, {
    type: 'tab.rename',
    tabId: requireString(params, 'tabId'),
    label: optionalString(params, 'label') ?? ''
  })
}

export function tabMove(context: ModelContext, params: Params): MutationResult {
  return dispatch(context, {
    type: 'tab.move',
    tabId: requireString(params, 'tabId'),
    insertIndex: requireIndex(params, 'insertIndex')
  })
}

// ---------------------------------------------------------------------------
// Panes
// ---------------------------------------------------------------------------

export function paneSplit(context: ModelContext, params: Params): MutationResult {
  return dispatch(context, {
    type: 'pane.split',
    direction: requireEnum(params, 'direction', SPLIT_DIRECTIONS),
    ...maybe('targetPaneId', optionalString(params, 'targetPaneId')),
    ...maybe('ratio', optionalNumber(params, 'ratio')),
    ...maybe('cwd', optionalString(params, 'cwd')),
    ...maybe('focus', optionalBoolean(params, 'focus')),
    ...maybe('command', optionalString(params, 'command')),
    ...maybe('args', optionalStringArray(params, 'args')),
    ...maybe('env', optionalEnv(params, 'env'))
  })
}

export function paneClose(context: ModelContext, params: Params): MutationResult {
  return dispatch(context, { type: 'pane.close', paneId: requireString(params, 'paneId') })
}

export function paneFocus(context: ModelContext, params: Params): MutationResult {
  return dispatch(context, { type: 'pane.focus', paneId: requireString(params, 'paneId') })
}

export function paneFocusDirection(context: ModelContext, params: Params): MutationResult {
  return dispatch(context, {
    type: 'pane.focus_direction',
    direction: requireEnum(params, 'direction', PANE_DIRECTIONS),
    ...maybe('paneId', optionalString(params, 'paneId')),
    ...maybe('viewport', optionalViewport(params))
  })
}

export function paneResize(context: ModelContext, params: Params): MutationResult {
  return dispatch(context, {
    type: 'pane.resize',
    direction: requireEnum(params, 'direction', PANE_DIRECTIONS),
    ...maybe('paneId', optionalString(params, 'paneId')),
    ...maybe('amount', optionalNumber(params, 'amount')),
    ...maybe('viewport', optionalViewport(params))
  })
}

export function paneSwap(context: ModelContext, params: Params): MutationResult {
  return dispatch(context, {
    type: 'pane.swap',
    ...maybe('paneId', optionalString(params, 'paneId')),
    ...maybe('direction', optionalEnum(params, 'direction', PANE_DIRECTIONS)),
    ...maybe('sourcePaneId', optionalString(params, 'sourcePaneId')),
    ...maybe('targetPaneId', optionalString(params, 'targetPaneId')),
    ...maybe('viewport', optionalViewport(params))
  })
}

/**
 * Move a pane to another tab or workspace. `destination` is `core`'s
 * `PaneMoveDestination`; herdr's socket (`herdr-api/methods.ts`) validates it and the
 * unchanged cases before it gets here.
 */
export function paneMove(context: ModelContext, params: Params): MutationResult {
  const destination = params['destination']
  if (typeof destination !== 'object' || destination === null) throw new RequestError(ErrorCodes.badRequest, '`destination` must be an object')
  return dispatch(context, {
    type: 'pane.move',
    paneId: requireString(params, 'paneId'),
    destination: destination as PaneMoveDestination,
    ...maybe('focus', optionalBoolean(params, 'focus'))
  })
}

export function paneZoom(context: ModelContext, params: Params): MutationResult {
  return dispatch(context, {
    type: 'pane.zoom',
    ...maybe('paneId', optionalString(params, 'paneId')),
    ...maybe('mode', optionalEnum(params, 'mode', ZOOM_MODES))
  })
}

export function paneRename(context: ModelContext, params: Params): MutationResult {
  const label = params['label']
  return dispatch(context, {
    type: 'pane.rename',
    paneId: requireString(params, 'paneId'),
    label: label === undefined || label === null ? null : String(label)
  })
}

/**
 * Scroll a pane, clamped to the scrollback that exists.
 *
 * Clamped here rather than in `core` because only the runtime knows how much history a
 * pane has: `core` has never seen a terminal.
 */
export function paneScroll(context: ModelContext, params: Params): MutationResult {
  const paneId = requireString(params, 'paneId')
  const requested = Math.max(0, Math.floor(requireNumber(params, 'offsetFromBottom')))
  const pane = context.runtime.state.panes.get(paneId)
  if (!pane) throw new RequestError(ErrorCodes.paneNotFound, `no pane ${paneId}`)
  const session = pane.sessionId === null ? undefined : context.sessions.get(pane.sessionId)
  const available = session?.emulator.scrollbackLines ?? 0
  return dispatch(context, {
    type: 'pane.scroll',
    paneId,
    offsetFromBottom: Math.min(requested, available)
  })
}

export function paneInputSet(context: ModelContext, params: Params): MutationResult {
  return dispatch(context, {
    type: 'pane.input.set',
    paneId: requireString(params, 'paneId'),
    rightClick: requireEnum(params, 'rightClick', ['app', 'pane'] as const)
  })
}

/**
 * The link under a cell, if any.
 *
 * Returns the URL rather than opening it. Opening a browser from the daemon would mean
 * the daemon deciding what `xdg-open` means on a machine it may not be sitting at —
 * over SSH in phase 6 the answer is emphatically the client's.
 */
export function paneLinkActivate(context: ModelContext, params: Params): PaneLinkActivateResult {
  const paneId = requireString(params, 'paneId')
  const viewportRow = Math.max(0, Math.floor(requireNumber(params, 'viewportRow')))
  const col = Math.max(0, Math.floor(requireNumber(params, 'col')))
  const pane = context.runtime.state.panes.get(paneId)
  if (!pane) throw new RequestError(ErrorCodes.paneNotFound, `no pane ${paneId}`)
  const lines = paneLines(context, paneId)
  const session = pane.sessionId === null ? undefined : context.sessions.get(pane.sessionId)
  // The caller names a row on screen; the content array counts from the top of history.
  const base = Math.max(0, (session?.emulator.scrollbackLines ?? 0) - pane.scrollOffset)
  const hit = linkAt(lines, { row: base + viewportRow, col })
  return hit === null ? { url: null, range: null } : { url: hit.url, range: hit.range }
}

/**
 * Write a pane's scrollback somewhere an editor can open it.
 *
 * herdr opens `$EDITOR` in a new pane over the same content. That needs a pane spawned
 * with an argv the daemon assembles, which is phase 5's agent-launch machinery; until
 * then the daemon produces the file and the client decides what to do with it.
 */
export function paneEditScrollback(context: ModelContext, params: Params): PaneEditScrollbackResult {
  const paneId = requireString(params, 'paneId')
  const lines = paneLines(context, paneId)
  // Trailing blank rows are the terminal's padding, not the user's scrollback.
  let end = lines.length
  while (end > 0 && (lines[end - 1] ?? '').length === 0) end -= 1
  const body = lines.slice(0, end).join('\n')
  const path = join(tmpdir(), `herdr-${paneId}-${Date.now()}.txt`)
  writeFileSync(path, body.length === 0 ? '' : `${body}\n`, { mode: 0o600 })
  return { path, lines: end }
}

export function paneSelectionRead(context: ModelContext, params: Params): PaneSelectionReadResult {
  const paneId = requireString(params, 'paneId')
  const lines = paneLines(context, paneId)
  return { text: readSelection(lines, requirePoint(params, 'anchor'), requirePoint(params, 'cursor')) }
}

export function paneCopyMotion(context: ModelContext, params: Params): PaneCopyMotionResult {
  const paneId = requireString(params, 'paneId')
  const lines = paneLines(context, paneId)
  const motion = requireEnum(params, 'motion', COPY_MOTIONS)
  return { cursor: applyMotion(lines, requirePoint(params, 'cursor'), motion) }
}

export function paneCopySearch(context: ModelContext, params: Params): PaneCopySearchResult {
  const paneId = requireString(params, 'paneId')
  const lines = paneLines(context, paneId)
  const query = requireString(params, 'query')
  const direction = requireEnum(params, 'direction', ['forward', 'backward'] as const)
  const cursor = requirePoint(params, 'cursor')
  const previous = optionalRange(params, 'previous')
  // herdr's `handle_pane_copy_search`: every match in reading order (smart case), the
  // first after the cursor (forward) or the last before it (backward), wrapping, and a
  // window of at most 1024 around it with the exact total.
  const matches: { start: { row: number; col: number }; end: { row: number; col: number } }[] = []
  if (query.length > 0) {
    const caseSensitive = /\p{Lu}/u.test(query)
    const needle = caseSensitive ? query : query.toLowerCase()
    lines.forEach((line, row) => {
      const hay = caseSensitive ? line : line.toLowerCase()
      for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) {
        matches.push({ start: { row, col: at }, end: { row, col: at + needle.length } })
      }
    })
  }
  const total = matches.length
  if (total === 0) return { match: null, matches: [], total: 0 }
  const compare = (a: { row: number; col: number }, b: { row: number; col: number }): number => a.row - b.row || a.col - b.col
  // herdr's ends are inclusive; ours are exclusive, hence the `- 1`s.
  const origin = direction === 'forward'
    ? (previous === undefined ? cursor : { row: previous.end.row, col: previous.end.col - 1 })
    : (previous?.start ?? cursor)
  let target = -1
  matches.forEach((match, index) => {
    // A first search may land on a match at the cursor itself (herdr's starts strictly after it).
    if (direction === 'forward' && target === -1 && (previous === undefined ? compare(match.start, origin) >= 0 : compare(match.start, origin) > 0)) target = index
    if (direction === 'backward' && compare({ row: match.end.row, col: match.end.col - 1 }, origin) < 0) target = index
  })
  if (target === -1) target = direction === 'forward' ? 0 : total - 1
  const retained = Math.min(1024, total)
  const start = Math.min(Math.max(0, target - Math.floor(retained / 2)), total - retained)
  return { match: matches[target] ?? null, matches: matches.slice(start, start + retained), total, current: target - start, currentGlobal: target + 1 }
}

export function layoutSetSplitRatio(context: ModelContext, params: Params): MutationResult {
  return dispatch(context, {
    type: 'layout.set_split_ratio',
    path: requireBooleanPath(params, 'path'),
    ratio: requireNumber(params, 'ratio'),
    ...maybe('tabId', optionalString(params, 'tabId')),
    ...maybe('paneId', optionalString(params, 'paneId'))
  })
}

/** Spread a key only when it has a value, so `exactOptionalPropertyTypes` stays honest. */
function maybe<K extends string, V>(key: K, value: V | undefined): Record<K, V> | Record<string, never> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, V>)
}
