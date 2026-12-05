/**
 * herdr's layout shapes: `PaneLayoutSnapshot` (geometry) and `LayoutDescription` (the
 * portable tree `layout.export` / `layout.apply` speak), over our layout trees.
 *
 * Geometry needs an area. herdr has the client's `terminal_area` in the same process;
 * our daemon has no screen. What it does have is every pane's terminal size, which the
 * drawing client set (`session.resize`) from the rect it gave that pane. So a tab's area
 * is rebuilt from its panes' sizes: widths add across a left/right split, heights
 * across a top/bottom one. That is the content area the client laid out, less the
 * borders it drew. A tab with a pane that has no terminal yet falls back to `core`'s
 * `DEFAULT_VIEWPORT`, as the geometric actions do when a caller sends no viewport.
 *
 * The same area is passed to the geometric actions, so `pane.neighbor` and
 * `pane.focus_direction` agree with the rects `pane.layout` reports.
 */
import { DEFAULT_VIEWPORT, placements, splitBorders, type LayoutNode, type Rect } from '@leap-chorus/core'
import type { TabRecord, WireLayoutNode } from '@leap-chorus/protocol'
import type { ModelContext } from '../rpc/session-model.js'
import { publicPaneId, publicTabId, publicWorkspaceId } from './ids.js'

export type AreaOf = (tab: TabRecord) => Rect

export interface PaneLayoutRect { x: number; y: number; width: number; height: number }

export interface PaneLayoutSnapshot {
  workspace_id: string
  tab_id: string
  zoomed: boolean
  area: PaneLayoutRect
  focused_pane_id: string
  panes: { pane_id: string; focused: boolean; rect: PaneLayoutRect }[]
  splits: { id: string; direction: 'right' | 'down'; ratio: number; rect: PaneLayoutRect }[]
}

export type LayoutNodeDescription =
  | { type: 'pane'; pane_id?: string; label?: string; cwd?: string; command?: string[] }
  | { type: 'split'; direction: 'right' | 'down'; ratio: number; first: LayoutNodeDescription; second: LayoutNodeDescription }

export interface LayoutDescription {
  workspace_id: string
  tab_id: string
  zoomed: boolean
  focused_pane_id: string
  root: LayoutNodeDescription
}

export function coreNode(node: WireLayoutNode): LayoutNode {
  return node.type === 'pane'
    ? { kind: 'pane', id: node.paneId }
    : { kind: 'split', direction: node.direction, ratio: node.ratio, first: coreNode(node.first), second: coreNode(node.second) }
}

/** A tab's area, rebuilt from its panes' terminal sizes (see the file comment). */
export function areaOf(model: ModelContext): AreaOf {
  const sizeOf = (paneId: string): { width: number; height: number } | null => {
    const pane = model.runtime.state.panes.get(paneId)
    const session = pane?.sessionId === null || pane?.sessionId === undefined ? undefined : model.sessions.get(pane.sessionId)
    return session === undefined ? null : { width: session.emulator.cols, height: session.emulator.rows }
  }
  const size = (node: WireLayoutNode): { width: number; height: number } | null => {
    if (node.type === 'pane') return sizeOf(node.paneId)
    const a = size(node.first)
    const b = size(node.second)
    if (a === null || b === null) return null
    return node.direction === 'horizontal'
      ? { width: a.width + b.width, height: Math.max(a.height, b.height) }
      : { width: Math.max(a.width, b.width), height: a.height + b.height }
  }
  return (tab) => {
    // A zoomed tab's focused pane was sized to the whole area; the others are stale.
    const found = tab.zoomed ? sizeOf(tab.focusedPaneId) : size(tab.layout)
    // No terminal to measure: herdr's headless size (`server.headless_cols/rows`).
    if (found === null) {
      const headless = model.runtime.initialPaneSize
      return headless === undefined ? DEFAULT_VIEWPORT : { x: 0, y: 0, width: headless.cols, height: headless.rows }
    }
    return { x: 0, y: 0, ...found }
  }
}

/** herdr's `split_path_id`: `split_<index>_root`, or the path as 0/1 digits. */
function splitId(index: number, path: readonly boolean[]): string {
  return `split_${index}_${path.length === 0 ? 'root' : path.map((right) => (right ? '1' : '0')).join('')}`
}

const rectOf = (r: Rect): PaneLayoutRect => ({ x: r.x, y: r.y, width: r.width, height: r.height })

/** herdr's `pane_layout_snapshot`. */
export function layoutSnapshot(tab: TabRecord, area: Rect): PaneLayoutSnapshot {
  const node = coreNode(tab.layout)
  return {
    workspace_id: publicWorkspaceId(tab.workspaceId),
    tab_id: publicTabId(tab.workspaceId, tab.tabId),
    zoomed: tab.zoomed,
    area: rectOf(area),
    focused_pane_id: publicPaneId(tab.workspaceId, tab.focusedPaneId),
    panes: placements(node, area).map((entry) => ({
      pane_id: publicPaneId(tab.workspaceId, entry.id),
      focused: entry.id === tab.focusedPaneId,
      rect: rectOf(entry.rect)
    })),
    splits: splitBorders(node, area).map((split, index) => ({
      id: splitId(index, split.path),
      direction: split.direction === 'horizontal' ? 'right' : 'down',
      ratio: split.ratio,
      rect: rectOf(split.area)
    }))
  }
}

/** herdr's `layout_description`: the tree with each pane's label, cwd and launch argv. */
export function layoutDescription(model: ModelContext, tab: TabRecord): LayoutDescription {
  const describe = (node: WireLayoutNode): LayoutNodeDescription => {
    if (node.type === 'split') {
      return {
        type: 'split',
        direction: node.direction === 'horizontal' ? 'right' : 'down',
        ratio: node.ratio,
        first: describe(node.first),
        second: describe(node.second)
      }
    }
    const pane = model.runtime.state.panes.get(node.paneId)
    const out: LayoutNodeDescription = { type: 'pane', pane_id: publicPaneId(tab.workspaceId, node.paneId) }
    if (pane?.label !== null && pane?.label !== undefined) out.label = pane.label
    if (pane !== undefined && pane.cwd.length > 0) out.cwd = pane.cwd
    if (pane?.command !== null && pane?.command !== undefined) out.command = [pane.command, ...pane.args]
    return out
  }
  return {
    workspace_id: publicWorkspaceId(tab.workspaceId),
    tab_id: publicTabId(tab.workspaceId, tab.tabId),
    zoomed: tab.zoomed,
    focused_pane_id: publicPaneId(tab.workspaceId, tab.focusedPaneId),
    root: describe(tab.layout)
  }
}

/** Structure and ratios, for telling whether a tab's layout changed. */
export function layoutKey(tab: TabRecord): string {
  return `${tab.zoomed ? 'z' : ''}${JSON.stringify(tab.layout)}`
}
