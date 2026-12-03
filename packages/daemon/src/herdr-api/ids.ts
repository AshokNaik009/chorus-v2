/**
 * herdr's public ids, over ours.
 *
 * herdr addresses a workspace as `w<n>`, a tab as `w<n>:t<m>` and a pane as
 * `w<n>:p<m>`, numbering tabs and panes per workspace (`src/workspace.rs`
 * `public_pane_id_for_number`). Ours are global counters: `w1`, `t3`, `p7`. Exposing
 * `w1:t3` and `w1:p7` keeps herdr's shape, needs no table, and maps back by taking the
 * part after the colon. A script that treats ids as opaque, which herdr's docs tell it
 * to, cannot tell the difference.
 *
 * Accepted on input, as herdr accepts them (`src/app/ids.rs`): the public form, our
 * bare id (`p7`), and for workspaces a 1-based position (`1`).
 */
import type { SessionStateSnapshot } from '@leap-chorus/protocol'
import { RequestError } from '../rpc/params.js'

export function publicWorkspaceId(workspaceId: string): string {
  return workspaceId
}

export function publicTabId(workspaceId: string, tabId: string): string {
  return `${workspaceId}:${tabId}`
}

export function publicPaneId(workspaceId: string, paneId: string): string {
  return `${workspaceId}:${paneId}`
}

export function resolveWorkspaceId(state: SessionStateSnapshot, raw: string): string {
  if (state.workspaces.some((workspace) => workspace.workspaceId === raw)) return raw
  const position = /^\d+$/u.test(raw) ? Number.parseInt(raw, 10) : Number.NaN
  const byPosition = state.workspaceOrder[position - 1]
  if (byPosition !== undefined) return byPosition
  throw new RequestError('workspace_not_found', `workspace ${raw} not found`)
}

export function resolveTabId(state: SessionStateSnapshot, raw: string): string {
  const local = raw.includes(':') ? raw.slice(raw.lastIndexOf(':') + 1) : raw
  if (state.tabs.some((tab) => tab.tabId === local)) return local
  throw new RequestError('tab_not_found', `tab ${raw} not found`)
}

export function resolvePaneId(state: SessionStateSnapshot, raw: string): string {
  const local = raw.includes(':') ? raw.slice(raw.lastIndexOf(':') + 1) : raw
  if (state.panes.some((pane) => pane.paneId === local)) return local
  throw new RequestError('pane_not_found', `pane ${raw} not found`)
}
