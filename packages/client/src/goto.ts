/**
 * herdr's Go To navigator (`keys.goto`, `prefix+g`): every workspace and every pane in
 * one filterable list.
 *
 * Ported from herdr's `navigator_rows` (`src/client/shell/aggregate_navigation.rs`),
 * `render_navigator_overlay` (`src/client/shell/overlays.rs`) and the navigator keys in
 * `src/client/shell/overlay_input.rs` (Apache-2.0; see NOTICE): the label rules, the
 * word search, the `b/w/i/d` status filters and the hint lines are herdr's. herdr-ts has
 * one machine, so there are no Machine rows (herdr draws them only when federated).
 */

import type { GitRepoSummary, SessionStateSnapshot, WireAgentStatus, WireLayoutNode } from '@leap-chorus/protocol'
import { ATTR_BOLD } from '@leap-chorus/protocol'
import { ScreenBuffer, truncate, type Rect, type Style } from '@leap-chorus/tui'
import type { Palette } from './chrome.js'
import { agentGlyph, orderedWorkspaces, tabsOf, workspaceTitle } from './model.js'
import { drawPanel } from './overlay.js'
import { renderScrollbar } from './scrollview.js'

export type GotoFilter = 'blocked' | 'working' | 'idle' | 'done'

export interface GotoRow {
  readonly kind: 'workspace' | 'pane'
  readonly id: string
  readonly label: string
  readonly meta: string
  readonly detail: string
  readonly agent: string | null
  /** Null for a workspace row. */
  readonly status: WireAgentStatus | null
  readonly current: boolean
}

function layoutPaneIds(node: WireLayoutNode, out: string[] = []): string[] {
  if (node.type === 'pane') out.push(node.paneId)
  else {
    layoutPaneIds(node.first, out)
    layoutPaneIds(node.second, out)
  }
  return out
}

/** herdr's `navigator_rows`. */
export function gotoRows(
  state: SessionStateSnapshot,
  query: string,
  filter: GotoFilter | null,
  summaries: ReadonlyMap<string, GitRepoSummary> = new Map(),
  publicIds: Readonly<Record<string, string>> = {}
): GotoRow[] {
  const words = query.trim().toLowerCase().split(/\s+/u).filter((word) => word.length > 0)
  const text = (value: string | null | undefined): boolean => {
    if (words.length === 0) return true
    if (value === null || value === undefined) return false
    const lower = value.toLowerCase()
    return words.every((word) => lower.includes(word))
  }
  const filtering = filter !== null || words.length > 0
  const rows: GotoRow[] = []
  for (const workspace of orderedWorkspaces(state)) {
    const summary = summaries.get(workspace.workspaceId)
    const branch = summary !== undefined && summary.isRepo && summary.branch.length > 0 ? summary.branch : null
    const workspaceLabel = workspaceTitle(workspace)
    const workspaceMatches = words.length > 0 && (text(workspaceLabel) || (branch !== null && text(branch)))
    const tabs = tabsOf(state, workspace.workspaceId)
    const multipleTabs = tabs.length > 1
    const children: GotoRow[] = []
    for (const tab of tabs) {
      const tabLabel = tab.label !== null && tab.label.length > 0 ? tab.label : String(tab.number)
      const tabMatches = workspaceMatches || (words.length > 0 && text(tabLabel))
      // herdr's "named" tab: a custom label, or one that is not a number.
      const tabName = tab.label !== null && tab.label.length > 0 ? tab.label : null
      const paneIds = layoutPaneIds(tab.layout)
      paneIds.forEach((paneId, index) => {
        const pane = state.panes.find((candidate) => candidate.paneId === paneId)
        if (pane === undefined) return
        const status: WireAgentStatus = pane.agentStatus ?? 'unknown'
        const agentKind = pane.agent ?? null
        const name = pane.label !== null && pane.label.length > 0 ? pane.label : null
        const title = pane.title !== null && pane.title.length > 0 ? pane.title : null
        let label: string
        if (paneIds.length === 1) {
          label = name ?? tabName ?? title ?? (multipleTabs ? `${agentKind ?? 'terminal'} · ${tabLabel}` : workspaceLabel)
        } else {
          const paneName = name ?? title ?? agentKind ?? 'terminal'
          label = tabName !== null && tabName !== paneName ? `${tabName} · ${paneName} · ${index + 1}` : `${paneName} · ${index + 1}`
        }
        const statusPasses = filter === null || status === filter
        const publicId = publicIds[paneId] ?? paneId
        const textPasses = tabMatches || text(label) || text(pane.cwd) || text(agentKind) || text(title) || text(publicId)
        if (!statusPasses || (words.length > 0 && !textPasses)) return
        children.push({
          kind: 'pane',
          id: paneId,
          label,
          meta: pane.cwd,
          detail: `${workspaceLabel} / ${tabLabel} / ${publicId}`,
          agent: agentKind,
          status,
          current: state.focusedPaneId === paneId
        })
      })
    }
    if (!filtering || children.length > 0 || (filter === null && words.length > 0 && workspaceMatches)) {
      rows.push({ kind: 'workspace', id: workspace.workspaceId, label: workspaceLabel, meta: branch ?? '', detail: workspace.cwd, agent: null, status: null, current: false })
      rows.push(...children)
    }
  }
  return rows
}

export type GotoOutcome =
  | { readonly kind: 'none' }
  | { readonly kind: 'close' }
  | { readonly kind: 'workspace'; readonly id: string }
  | { readonly kind: 'pane'; readonly id: string }

export class GotoNavigator {
  query = ''
  filter: GotoFilter | null = null
  searching = false
  private selected: string | null = null
  private scroll = 0

  constructor(
    private state: SessionStateSnapshot,
    private summaries: ReadonlyMap<string, GitRepoSummary>,
    private publicIds: Readonly<Record<string, string>> = {}
  ) {
    // herdr opens on the current row.
    this.selected = state.focusedPaneId
  }

  /** The state changed under the open navigator. */
  update(state: SessionStateSnapshot, summaries: ReadonlyMap<string, GitRepoSummary>, publicIds: Readonly<Record<string, string>>): void {
    this.state = state
    this.summaries = summaries
    this.publicIds = publicIds
  }

  rows(): GotoRow[] {
    return gotoRows(this.state, this.query, this.filter, this.summaries, this.publicIds)
  }

  /** herdr's `navigator_selected_index`: the remembered row, else the first pane row. */
  selectedIndex(rows: readonly GotoRow[] = this.rows()): number {
    const at = rows.findIndex((row) => `${row.kind}:${row.id}` === this.selected || row.id === this.selected)
    if (at >= 0) return at
    const firstPane = rows.findIndex((row) => row.kind === 'pane')
    return firstPane >= 0 ? firstPane : 0
  }

  private select(rows: readonly GotoRow[], index: number): void {
    const row = rows[Math.max(0, Math.min(rows.length - 1, index))]
    if (row !== undefined) this.selected = row.kind === 'pane' ? row.id : `workspace:${row.id}`
  }

  private activate(): GotoOutcome {
    const rows = this.rows()
    const row = rows[this.selectedIndex(rows)]
    if (row === undefined) return { kind: 'none' }
    return { kind: row.kind, id: row.id }
  }

  handleKey(name: string, char: string | undefined, ctrl: boolean): GotoOutcome {
    const rows = this.rows()
    const index = this.selectedIndex(rows)
    if (name === 'escape') {
      if (this.searching) {
        this.searching = false
        return { kind: 'none' }
      }
      return { kind: 'close' }
    }
    if (name === 'enter') return this.activate()
    if (this.searching) {
      if (name === 'up' || (ctrl && char === 'p')) this.select(rows, index - 1)
      else if (name === 'down' || (ctrl && char === 'n')) this.select(rows, index + 1)
      else if (name === 'backspace') this.query = this.query.slice(0, -1)
      else if (ctrl && char === 'u') this.query = ''
      else if (!ctrl && char !== undefined && char.length > 0) this.query += char
      return { kind: 'none' }
    }
    if (name === 'left' || name === 'right') {
      // herdr: jump to the previous / next workspace's first pane.
      const starts = rows.map((row, at) => (row.kind === 'workspace' ? at : -1)).filter((at) => at >= 0)
      const own = [...starts].reverse().find((at) => at <= index) ?? 0
      const target = name === 'left' ? [...starts].reverse().find((at) => at < own) : starts.find((at) => at > own)
      if (target !== undefined) this.select(rows, rows[target + 1]?.kind === 'pane' ? target + 1 : target)
      return { kind: 'none' }
    }
    if (name === 'backspace') {
      this.filter = null
      return { kind: 'none' }
    }
    if (name === 'home') this.select(rows, 0)
    else if (name === 'end' || (!ctrl && char === 'G')) this.select(rows, rows.length - 1)
    else if (name === 'up' || (!ctrl && char === 'k')) this.select(rows, index - 1)
    else if (name === 'down' || (!ctrl && char === 'j')) this.select(rows, index + 1)
    else if (ctrl && char === 'd') this.select(rows, index + 8)
    else if (ctrl && char === 'u') this.select(rows, index - 8)
    else if (!ctrl && char === '/') {
      this.searching = true
      this.filter = null
    } else if (!ctrl && char === 'a') {
      this.filter = null
      this.query = ''
    } else if (!ctrl && (char === 'b' || char === 'w' || char === 'i' || char === 'd')) {
      this.filter = ({ b: 'blocked', w: 'working', i: 'idle', d: 'done' } as const)[char]
      this.query = ''
    }
    return { kind: 'none' }
  }

  /** A click: the row under it is activated. */
  handleClick(row: number, cols: number, rows: number): GotoOutcome {
    const outer = this.area(cols, rows)
    if (outer === null) return { kind: 'close' }
    if (row < outer.y || row >= outer.y + outer.height) return { kind: 'close' }
    const list = this.rows()
    const at = this.scroll + (row - (outer.y + 3))
    if (row < outer.y + 3 || at < 0 || at >= list.length) return { kind: 'none' }
    this.select(list, at)
    return this.activate()
  }

  scrollBy(delta: number): void {
    const rows = this.rows()
    this.select(rows, this.selectedIndex(rows) + delta)
  }

  /** herdr: `min(w-4, 116) × min(h-2, 42)`, centred. */
  area(cols: number, rows: number): Rect | null {
    const width = Math.min(Math.max(0, cols - 4), 116)
    const height = Math.min(Math.max(0, rows - 2), 42)
    if (width < 4 || height < 9) return null
    return { x: Math.floor((cols - width) / 2), y: Math.floor((rows - height) / 2), width, height }
  }

  render(buffer: ScreenBuffer, cols: number, screenRows: number, palette: Palette): void {
    const outer = this.area(cols, screenRows)
    if (outer === null) return
    const inner = drawPanel(buffer, outer, palette)
    if (inner === null) return
    const panel = palette.sidebar
    const dim: Style = { ...panel, fg: palette.idleBorder.fg }
    const text: Style = { ...panel, fg: palette.paneTitle.fg }
    const right = inner.x + inner.width
    buffer.writeString(outer.x + 2, outer.y, truncate(' Go to ', Math.max(0, outer.width - 4)), { ...panel, fg: palette.focusBorder.fg }, outer.x + outer.width - 2)

    const rows = this.rows()
    const search = this.searching
      ? ` / ${this.query}█`
      : this.filter !== null
        ? ` / ${this.filter}`
        : this.query.length === 0
          ? ' / search agents and terminals'
          : ` / ${this.query}`
    const terminals = rows.filter((row) => row.kind === 'pane').length
    const count = `${terminals} ${terminals === 1 ? 'terminal' : 'terminals'}`
    buffer.writeString(inner.x, inner.y, truncate(search, Math.max(0, inner.width - count.length - 1)), this.searching ? text : dim, right)
    buffer.writeString(right - count.length, inner.y, count, dim, right)
    buffer.writeString(inner.x, inner.y + 1, '─'.repeat(inner.width), { ...panel, fg: palette.surface1.bg }, right)

    const body: Rect = { x: inner.x, y: inner.y + 2, width: inner.width, height: Math.max(0, inner.height - 5) }
    const selected = this.selectedIndex(rows)
    const max = Math.max(0, rows.length - body.height)
    this.scroll = Math.min(Math.max(this.scroll, selected - (body.height - 1)), selected, max)
    this.scroll = Math.max(0, this.scroll)
    const bar = max > 0 && body.width > 1
    const rowWidth = body.width - (bar ? 1 : 0)
    if (rows.length === 0) buffer.writeString(body.x, body.y, truncate(' No matching agents or terminals', body.width), dim, right)
    for (let ix = this.scroll; ix < Math.min(rows.length, this.scroll + body.height); ix++) {
      const row = rows[ix] as GotoRow
      const y = body.y + (ix - this.scroll)
      const isSelected = ix === selected
      const base: Style = isSelected ? { ...palette.accent, attrs: ATTR_BOLD } : text
      const style: Style = row.status === null ? { ...base, attrs: base.attrs | ATTR_BOLD } : base
      buffer.fill({ x: body.x, y, width: rowWidth, height: 1 }, ' ', style)
      const isPane = row.kind === 'pane'
      const connector = !isPane ? '' : rows[ix + 1]?.kind === 'pane' ? '├─ ' : '└─ '
      const padding = 1
      const indent = `${' '.repeat(padding)}${connector}`
      const current = row.current ? '◆ ' : ''
      const dot = row.status === null ? '' : (agentGlyph(row.status) ?? '·')
      const label = `${indent}${current}${dot}${dot.length > 0 ? ' ' : ''}${row.label}`
      const columns = row.status === null ? 0 : rowWidth >= 64 ? 24 : rowWidth >= 36 ? 12 : 0
      buffer.writeString(body.x, y, truncate(label, Math.max(0, rowWidth - columns)), style, body.x + rowWidth)
      if (isPane && !isSelected) buffer.writeString(body.x + padding, y, connector.slice(0, 2), { ...style, fg: palette.idleBorder.fg }, body.x + rowWidth)
      if (row.status !== null && !isSelected) {
        const at = body.x + indent.length + current.length
        buffer.writeString(at, y, dot, { ...panel, fg: (palette.agent[row.status] ?? palette.agent['unknown'] ?? panel).fg }, body.x + rowWidth)
      }
      const meta: Style = isSelected ? style : { ...style, fg: palette.idleBorder.fg }
      if (columns > 0) buffer.writeString(body.x + rowWidth - columns + 1, y, truncate(row.agent ?? 'terminal', 11), meta, body.x + rowWidth)
      if (columns === 24) buffer.writeString(body.x + rowWidth - 11, y, truncate(row.agent !== null ? (row.status ?? '') : 'shell', 11), meta, body.x + rowWidth)
      if (row.status === null && row.meta.length > 0) {
        const room = rowWidth - label.length - 1
        if (room > 0) {
          const shown = truncate(row.meta, room)
          buffer.writeString(body.x + rowWidth - shown.length, y, shown, style, body.x + rowWidth)
        }
      }
    }
    if (bar) renderScrollbar(buffer, { x: body.x + body.width - 1, y: body.y, width: 1, height: body.height }, this.scroll, rows.length, palette)
    const current = rows[selected]
    if (current !== undefined) {
      buffer.writeString(inner.x, inner.y + inner.height - 3, truncate(` ${current.detail}`, inner.width), { ...panel, fg: palette.paneTitle.fg }, right)
      buffer.writeString(inner.x, inner.y + inner.height - 2, truncate(` ${current.meta}`, inner.width), dim, right)
    }
    const hint = this.searching
      ? ' search type · move ↑↓/ctrl+n/p · open enter · back esc'
      : ' ↑↓/j/k rows · ←→ workspace · / search · a/b/w/i/d filter · enter open · esc close'
    buffer.writeString(inner.x, inner.y + inner.height - 1, truncate(hint, inner.width), dim, right)
  }
}
