/**
 * herdr's `WorkspaceInfo`, `TabInfo` and `PaneInfo`, built from our session snapshot.
 *
 * Field names, required fields and nullability follow herdr's
 * `docs/next/api/herdr-api.schema.json` (`success_response.$defs`). Fields herdr
 * marks optional and we have no source for are omitted rather than invented.
 */
import type {
  PaneRecord,
  SessionStateSnapshot,
  TabRecord,
  WireAgentStatus,
  WireLayoutNode,
  WorkspaceRecord
} from '@leap-chorus/protocol'
import { publicPaneId, publicTabId, publicTabNumber, publicWorkspaceId } from './ids.js'
import type { AgentBook, AgentSessionInfo, WorktreeMembership } from './agents.js'

export type AgentStatus = 'idle' | 'working' | 'blocked' | 'done' | 'unknown'

export interface WorkspaceInfo {
  workspace_id: string
  number: number
  label: string
  focused: boolean
  pane_count: number
  tab_count: number
  active_tab_id: string
  agent_status: AgentStatus
  /** Reported with `workspace.report_metadata`; omitted when empty, as herdr omits it. */
  tokens?: Record<string, string>
  /** The checkout `worktree.*` opened this workspace for; omitted otherwise. */
  worktree?: WorktreeMembership
}

export interface TabInfo {
  tab_id: string
  workspace_id: string
  number: number
  label: string
  focused: boolean
  pane_count: number
  agent_status: AgentStatus
}

export interface PaneInfo {
  pane_id: string
  workspace_id: string
  tab_id: string
  terminal_id: string
  focused: boolean
  revision: number
  agent: string | null
  agent_status: AgentStatus
  label: string | null
  title: string | null
  terminal_title: string | null
  cwd: string | null
  display_agent?: string
  state_labels?: Record<string, string>
  tokens?: Record<string, string>
  agent_session?: AgentSessionInfo
}

/** Where every pane sits, from the tab layouts. */
export class Snapshot {
  private readonly tabOfPane = new Map<string, TabRecord>()

  /**
   * `book` adds what herdr keeps per terminal and we keep beside the model (agent
   * names, reported metadata, tokens; `agents.ts`). Without one, those fields are absent.
   */
  constructor(readonly state: SessionStateSnapshot, readonly book?: AgentBook) {
    for (const tab of state.tabs) for (const paneId of panesOf(tab.layout)) this.tabOfPane.set(paneId, tab)
  }

  workspace(workspaceId: string): WorkspaceRecord | undefined {
    return this.state.workspaces.find((workspace) => workspace.workspaceId === workspaceId)
  }

  tab(tabId: string): TabRecord | undefined {
    return this.state.tabs.find((tab) => tab.tabId === tabId)
  }

  pane(paneId: string): PaneRecord | undefined {
    return this.state.panes.find((pane) => pane.paneId === paneId)
  }

  tabFor(paneId: string): TabRecord | undefined {
    return this.tabOfPane.get(paneId)
  }

  /** Workspaces in display order. */
  workspaces(): WorkspaceRecord[] {
    return this.state.workspaceOrder.flatMap((id) => this.workspace(id) ?? [])
  }

  tabsOf(workspaceId: string): TabRecord[] {
    return (this.workspace(workspaceId)?.tabIds ?? []).flatMap((id) => this.tab(id) ?? [])
  }

  panesOf(workspaceId: string): PaneRecord[] {
    return this.tabsOf(workspaceId).flatMap((tab) => panesOf(tab.layout).flatMap((id) => this.pane(id) ?? []))
  }

  /** The tab the user is looking at: the active tab of the active workspace. */
  activeTabId(): string | null {
    const workspace = this.state.activeWorkspaceId === null ? undefined : this.workspace(this.state.activeWorkspaceId)
    return workspace?.activeTabId ?? null
  }

  workspaceInfo(workspace: WorkspaceRecord): WorkspaceInfo {
    const tabs = this.tabsOf(workspace.workspaceId)
    const panes = this.panesOf(workspace.workspaceId)
    return {
      workspace_id: publicWorkspaceId(workspace.workspaceId),
      number: this.state.workspaceOrder.indexOf(workspace.workspaceId) + 1,
      label: workspace.label ?? basename(workspace.cwd),
      focused: this.state.activeWorkspaceId === workspace.workspaceId,
      pane_count: panes.length,
      tab_count: tabs.length,
      active_tab_id: publicTabId(workspace.workspaceId, workspace.activeTabId),
      agent_status: rollUp(panes),
      ...nonEmpty('tokens', this.book?.workspaceTokens(workspace.workspaceId)),
      ...worktreeField(this.book?.worktreeOf(workspace.workspaceId) ?? null)
    }
  }

  tabInfo(tab: TabRecord): TabInfo {
    const workspace = this.workspace(tab.workspaceId)
    const panes = panesOf(tab.layout).flatMap((id) => this.pane(id) ?? [])
    return {
      tab_id: publicTabId(tab.workspaceId, tab.tabId),
      workspace_id: publicWorkspaceId(tab.workspaceId),
      // herdr's public tab number (`tab.number`); the label falls back to the position.
      number: publicTabNumber(tab.workspaceId, tab.tabId) ?? (workspace?.tabIds.indexOf(tab.tabId) ?? -1) + 1,
      label: tab.label ?? String((workspace?.tabIds.indexOf(tab.tabId) ?? -1) + 1),
      focused: this.activeTabId() === tab.tabId,
      pane_count: panes.length,
      agent_status: rollUp(panes)
    }
  }

  paneInfo(pane: PaneRecord): PaneInfo {
    const tab = this.tabFor(pane.paneId)
    const workspaceId = tab?.workspaceId ?? ''
    const extras = this.book?.extras(pane)
    // herdr's `title` and `display_agent` are the newest reported metadata; without
    // any, ours fall back to the label / terminal title and the agent label (named).
    const displayAgent = extras?.displayAgent ?? pane.agent ?? null
    return {
      pane_id: publicPaneId(workspaceId, pane.paneId),
      workspace_id: publicWorkspaceId(workspaceId),
      tab_id: tab === undefined ? '' : publicTabId(workspaceId, tab.tabId),
      terminal_id: pane.sessionId ?? '',
      focused: this.state.focusedPaneId === pane.paneId,
      revision: this.state.revision,
      agent: pane.agent ?? null,
      agent_status: status(pane.agentStatus),
      label: pane.label,
      title: extras?.title ?? pane.label ?? pane.title,
      terminal_title: pane.title,
      cwd: pane.cwd.length === 0 ? null : pane.cwd,
      ...(displayAgent === null ? {} : { display_agent: displayAgent }),
      ...nonEmpty('state_labels', extras?.stateLabels),
      ...nonEmpty('tokens', extras?.tokens),
      ...(extras?.session == null ? {} : { agent_session: extras.session })
    }
  }
}

function nonEmpty<K extends string>(key: K, value: Record<string, string> | undefined): Partial<Record<K, Record<string, string>>> {
  return value === undefined || Object.keys(value).length === 0 ? {} : ({ [key]: value } as Record<K, Record<string, string>>)
}

export function panesOf(node: WireLayoutNode): string[] {
  return node.type === 'pane' ? [node.paneId] : [...panesOf(node.first), ...panesOf(node.second)]
}

function status(value: WireAgentStatus | null | undefined): AgentStatus {
  return value ?? 'unknown'
}

/**
 * herdr rolls a container's status up from its panes by attention priority
 * (`src/workspace/aggregate.rs` `pane_attention_priority`): blocked, then done (idle
 * and unseen), then working, then idle, then unknown.
 */
const URGENCY: readonly AgentStatus[] = ['blocked', 'done', 'working', 'idle', 'unknown']
function rollUp(panes: readonly PaneRecord[]): AgentStatus {
  let best: AgentStatus = 'unknown'
  for (const pane of panes) {
    const value = status(pane.agentStatus)
    if (URGENCY.indexOf(value) < URGENCY.indexOf(best)) best = value
  }
  return best
}

function basename(path: string): string {
  const parts = path.split('/').filter((part) => part.length > 0)
  return parts[parts.length - 1] ?? path
}

function worktreeField(membership: WorktreeMembership | null): { worktree?: WorktreeMembership } {
  return membership === null ? {} : { worktree: membership }
}
