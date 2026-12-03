/**
 * herdr's lifecycle events, derived from our session model.
 *
 * herdr emits an event at each mutation site. We have one place every mutation passes
 * through (`SessionRuntime.dispatch` → `onChange`), so the hub instead compares each new
 * snapshot with the last one and names what changed. The payloads are herdr's
 * (`EventData` in herdr-api.schema.json); the envelope is herdr's
 * `{event: "pane_created", data: {type: "pane_created", …}}`.
 *
 * History is bounded at herdr's 512 (`src/api/event_hub.rs` `MAX_EVENTS`). A subscriber
 * that falls further behind than that is told `events_lost`, as herdr tells it.
 *
 * `layout_updated` is sent for every tab whose tree, ratios or zoom changed, and for a
 * new tab, which is where herdr's mutation sites send it (split, close, resize, swap,
 * move, zoom, `layout.*`, tab creation). `pane_moved` is a pane that is in a different
 * tab than before. Both come after the tabs and panes they mention are created, so
 * their order relative to `tab_closed` / `workspace_closed` differs from herdr's, which
 * sends the closes first.
 *
 * `workspace_metadata_updated` is not a model change: the server pushes it when
 * `workspace.report_metadata` (or a token expiry) changes a workspace's tokens, as
 * herdr's `emit_workspace_token_updated` does.
 *
 * `workspace_reordered` and the three `worktree_*` events are pushed by their handlers
 * (`workspace.move_block`, `worktree.*`), as herdr's are: a block move replaces the
 * `workspace_moved` the diff would have named (`EventHub.rewriteNext`), and a worktree
 * event follows the workspace events its operation caused. Not sent, and named:
 * `pane_output_changed`, which herdr's schema declares and herdr itself never emits.
 */
import { DEFAULT_VIEWPORT } from '@leap-chorus/core'
import type { PaneInfo, TabInfo, WorkspaceInfo } from './shapes.js'
import { Snapshot } from './shapes.js'
import { publicPaneId, publicTabId, publicWorkspaceId } from './ids.js'
import { layoutKey, layoutSnapshot, type AreaOf } from './layout.js'

export interface EventEnvelope {
  readonly event: string
  readonly data: { readonly type: string } & Record<string, unknown>
}

export function envelope(type: string, data: Record<string, unknown>): EventEnvelope {
  return { event: type, data: { type, ...data } }
}

/** What changed between two snapshots, as herdr's events, in a stable order. */
export function deriveEvents(prev: Snapshot, next: Snapshot, areaOf: AreaOf = () => DEFAULT_VIEWPORT): EventEnvelope[] {
  const out: EventEnvelope[] = []
  const prevWs = new Map(prev.workspaces().map((w) => [w.workspaceId, w]))
  const nextWs = new Map(next.workspaces().map((w) => [w.workspaceId, w]))

  // ---- workspaces
  for (const [id, record] of nextWs) {
    if (!prevWs.has(id)) out.push(envelope('workspace_created', { workspace: next.workspaceInfo(record) }))
  }
  // ---- tabs and panes created (after their workspace, before anything else names them)
  const prevTabs = new Set(prev.state.tabs.map((t) => t.tabId))
  for (const tab of next.state.tabs) {
    if (!prevTabs.has(tab.tabId)) out.push(envelope('tab_created', { tab: next.tabInfo(tab) }))
  }
  const prevPanes = new Map(prev.state.panes.map((p) => [p.paneId, p]))
  for (const pane of next.state.panes) {
    if (!prevPanes.has(pane.paneId) && next.tabFor(pane.paneId) !== undefined) {
      out.push(envelope('pane_created', { pane: next.paneInfo(pane) }))
    }
  }

  // ---- panes changed or gone
  const nextPanes = new Map(next.state.panes.map((p) => [p.paneId, p]))
  for (const [id, before] of prevPanes) {
    const after = nextPanes.get(id)
    const tabBefore = prev.tabFor(id)
    if (after === undefined || next.tabFor(id) === undefined) {
      if (tabBefore !== undefined) {
        out.push(envelope('pane_closed', {
          pane_id: publicPaneId(tabBefore.workspaceId, id),
          workspace_id: publicWorkspaceId(tabBefore.workspaceId)
        }))
      }
      continue
    }
    const info = next.paneInfo(after)
    const tabAfter = next.tabFor(id)
    if (tabBefore !== undefined && tabAfter !== undefined && tabBefore.tabId !== tabAfter.tabId) {
      const createdWorkspace = prevWs.has(tabAfter.workspaceId) ? undefined : next.workspace(tabAfter.workspaceId)
      out.push(envelope('pane_moved', {
        previous_pane_id: publicPaneId(tabBefore.workspaceId, id),
        previous_workspace_id: publicWorkspaceId(tabBefore.workspaceId),
        previous_tab_id: publicTabId(tabBefore.workspaceId, tabBefore.tabId),
        pane: info,
        ...(createdWorkspace === undefined ? {} : { created_workspace: next.workspaceInfo(createdWorkspace) }),
        ...(prevTabs.has(tabAfter.tabId) ? {} : { created_tab: next.tabInfo(tabAfter) }),
        ...(nextWs.has(tabBefore.workspaceId) ? {} : { closed_workspace_id: publicWorkspaceId(tabBefore.workspaceId) }),
        ...(next.tab(tabBefore.tabId) === undefined ? { closed_tab_id: publicTabId(tabBefore.workspaceId, tabBefore.tabId) } : {})
      }))
    }
    if (!before.exited && after.exited) out.push(envelope('pane_exited', { pane_id: info.pane_id, workspace_id: info.workspace_id }))
    if ((before.agent ?? null) === null && (after.agent ?? null) !== null) {
      out.push(envelope('pane_agent_detected', { pane_id: info.pane_id, workspace_id: info.workspace_id, agent: after.agent ?? null }))
    }
    if ((before.agentStatus ?? null) !== (after.agentStatus ?? null) || (before.agent ?? null) !== (after.agent ?? null)) {
      out.push(envelope('pane_agent_status_changed', {
        pane_id: info.pane_id, workspace_id: info.workspace_id, agent_status: info.agent_status,
        agent: info.agent, title: info.title,
        ...(info.display_agent === undefined ? {} : { display_agent: info.display_agent }),
        ...(info.state_labels === undefined ? {} : { state_labels: info.state_labels })
      }))
    }
    if (before.label !== after.label || before.title !== after.title || before.cwd !== after.cwd) {
      out.push(envelope('pane_updated', { pane: info }))
    }
  }
  if (prev.state.focusedPaneId !== next.state.focusedPaneId && next.state.focusedPaneId !== null) {
    const pane = next.pane(next.state.focusedPaneId)
    if (pane !== undefined) {
      const info = next.paneInfo(pane)
      out.push(envelope('pane_focused', { pane_id: info.pane_id, workspace_id: info.workspace_id }))
    }
  }

  // ---- layouts changed (new tabs included)
  const prevLayouts = new Map(prev.state.tabs.map((t) => [t.tabId, layoutKey(t)]))
  for (const tab of next.state.tabs) {
    if (prevLayouts.get(tab.tabId) !== layoutKey(tab)) out.push(envelope('layout_updated', { layout: layoutSnapshot(tab, areaOf(tab)) }))
  }

  // ---- tabs changed or gone
  const nextTabs = new Map(next.state.tabs.map((t) => [t.tabId, t]))
  for (const before of prev.state.tabs) {
    const after = nextTabs.get(before.tabId)
    if (after === undefined) {
      out.push(envelope('tab_closed', {
        tab_id: publicTabId(before.workspaceId, before.tabId),
        workspace_id: publicWorkspaceId(before.workspaceId)
      }))
      continue
    }
    if (before.label !== after.label) {
      const info = next.tabInfo(after)
      out.push(envelope('tab_renamed', { tab_id: info.tab_id, workspace_id: info.workspace_id, label: info.label }))
    }
  }
  for (const [id, after] of nextWs) {
    const before = prevWs.get(id)
    if (before === undefined) continue
    const oldOrder = before.tabIds.filter((tabId) => after.tabIds.includes(tabId))
    const newOrder = after.tabIds.filter((tabId) => before.tabIds.includes(tabId))
    newOrder.forEach((tabId, index) => {
      if (oldOrder[index] !== tabId && oldOrder.indexOf(tabId) !== index && movedAlone(oldOrder, newOrder, tabId)) {
        out.push(envelope('tab_moved', {
          tab_id: publicTabId(id, tabId), workspace_id: publicWorkspaceId(id), insert_index: index,
          tabs: next.tabsOf(id).map((t) => next.tabInfo(t))
        }))
      }
    })
  }
  const prevActiveTab = prev.activeTabId()
  const nextActiveTab = next.activeTabId()
  if (prevActiveTab !== nextActiveTab && nextActiveTab !== null) {
    const tab = next.tab(nextActiveTab)
    if (tab !== undefined) {
      out.push(envelope('tab_focused', { tab_id: publicTabId(tab.workspaceId, tab.tabId), workspace_id: publicWorkspaceId(tab.workspaceId) }))
    }
  }

  // ---- workspaces changed or gone
  for (const [id, before] of prevWs) {
    const after = nextWs.get(id)
    if (after === undefined) {
      out.push(envelope('workspace_closed', { workspace_id: publicWorkspaceId(id), workspace: prev.workspaceInfo(before) }))
      continue
    }
    const infoBefore = prev.workspaceInfo(before)
    const infoAfter = next.workspaceInfo(after)
    if (before.label !== after.label) out.push(envelope('workspace_renamed', { workspace_id: infoAfter.workspace_id, label: infoAfter.label }))
    if (summary(infoBefore) !== summary(infoAfter)) out.push(envelope('workspace_updated', { workspace: infoAfter }))
  }
  const oldOrder = prev.state.workspaceOrder.filter((id) => nextWs.has(id))
  const newOrder = next.state.workspaceOrder.filter((id) => prevWs.has(id))
  newOrder.forEach((id, index) => {
    if (oldOrder[index] !== id && movedAlone(oldOrder, newOrder, id)) {
      out.push(envelope('workspace_moved', {
        workspace_id: publicWorkspaceId(id), insert_index: index,
        workspaces: next.workspaces().map((w) => next.workspaceInfo(w))
      }))
    }
  })
  if (prev.state.activeWorkspaceId !== next.state.activeWorkspaceId && next.state.activeWorkspaceId !== null) {
    out.push(envelope('workspace_focused', { workspace_id: publicWorkspaceId(next.state.activeWorkspaceId) }))
  }
  return out
}

/**
 * Changes the snapshot diff cannot see (an agent name, reported metadata, tokens),
 * pushed by the server as herdr's mutation sites push them: `pane_updated` for a pane
 * (`emit_pane_updated`), `workspace_metadata_updated` for workspace tokens
 * (`emit_workspace_token_updated`).
 */
export function bookEvents(snapshot: Snapshot, change: { panes?: readonly string[]; workspaces?: readonly string[] }): EventEnvelope[] {
  const out: EventEnvelope[] = []
  for (const paneId of change.panes ?? []) {
    const pane = snapshot.pane(paneId)
    if (pane !== undefined && snapshot.tabFor(paneId) !== undefined) out.push(envelope('pane_updated', { pane: snapshot.paneInfo(pane) }))
  }
  for (const workspaceId of change.workspaces ?? []) {
    const workspace = snapshot.workspace(workspaceId)
    if (workspace !== undefined) out.push(envelope('workspace_metadata_updated', { workspace: snapshot.workspaceInfo(workspace) }))
  }
  return out
}

/**
 * Events a handler pushes itself, because it knows what its action *was*: herdr's
 * `emit_worktree_*_event`, the `workspace_reordered` of `handle_workspace_move_block`,
 * and the `workspace_updated` of `set_worktree_membership` (a change the snapshot diff
 * cannot see, since the membership lives in the agent book).
 */
export function workspaceUpdatedEvent(workspace: WorkspaceInfo): EventEnvelope {
  return envelope('workspace_updated', { workspace })
}

export function workspaceReorderedEvent(workspaceIds: readonly string[], beforeWorkspaceId: string | null, workspaces: readonly WorkspaceInfo[]): EventEnvelope {
  return envelope('workspace_reordered', { workspace_ids: workspaceIds, before_workspace_id: beforeWorkspaceId, workspaces })
}

export function worktreeCreatedEvent(workspace: WorkspaceInfo, worktree: Record<string, unknown>): EventEnvelope {
  return envelope('worktree_created', { workspace, worktree })
}

export function worktreeOpenedEvent(workspace: WorkspaceInfo, worktree: Record<string, unknown>, alreadyOpen: boolean): EventEnvelope {
  return envelope('worktree_opened', { workspace, worktree, already_open: alreadyOpen })
}

export function worktreeRemovedEvent(
  workspaceId: string,
  workspace: WorkspaceInfo | null,
  worktree: Record<string, unknown>,
  forced: boolean
): EventEnvelope {
  return envelope('worktree_removed', { workspace_id: workspaceId, ...(workspace === null ? {} : { workspace }), worktree, forced })
}

/**
 * Is `id` the one element that moved? Moving one element shifts its neighbours too;
 * only the element whose removal makes the two orders equal is the one that moved.
 */
function movedAlone(before: readonly string[], after: readonly string[], id: string): boolean {
  const a = before.filter((x) => x !== id)
  const b = after.filter((x) => x !== id)
  return a.length === b.length && a.every((x, i) => x === b[i])
}

/** The fields whose change herdr reports as `workspace_updated`. */
function summary(info: WorkspaceInfo): string {
  return `${info.pane_count}|${info.tab_count}|${info.active_tab_id}|${info.agent_status}`
}

// ---- the hub ----------------------------------------------------------------------

export const MAX_EVENTS = 512

export class EventHub {
  private sequence = 0
  private readonly history: { seq: number; event: EventEnvelope }[] = []
  private readonly listeners = new Set<(seq: number, event: EventEnvelope) => void>()
  private last: Snapshot | null = null
  private rewrite: ((events: EventEnvelope[]) => EventEnvelope[]) | null = null

  get current(): number {
    return this.sequence
  }

  /** Feed the latest snapshot; emits what changed since the last one. */
  observe(snapshot: Snapshot, areaOf?: AreaOf): void {
    const prev = this.last
    this.last = snapshot
    if (prev === null) return
    let events = deriveEvents(prev, snapshot, areaOf)
    const rewrite = this.rewrite
    this.rewrite = null
    if (rewrite !== null) events = rewrite(events)
    for (const event of events) this.push(event)
  }

  /**
   * Rewrite the events of the next observed change: a handler that knows what a change
   * *was* (a block move) names it, where the diff alone would name its parts. Cleared by
   * that observation, or by `cancelRewrite` when the action changed nothing.
   */
  rewriteNext(rewrite: (events: EventEnvelope[]) => EventEnvelope[]): void {
    this.rewrite = rewrite
  }

  cancelRewrite(): void {
    this.rewrite = null
  }

  push(event: EventEnvelope): void {
    this.sequence += 1
    this.history.push({ seq: this.sequence, event })
    if (this.history.length > MAX_EVENTS) this.history.shift()
    for (const listener of this.listeners) listener(this.sequence, event)
  }

  listen(listener: (seq: number, event: EventEnvelope) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}

export type { PaneInfo, TabInfo }
