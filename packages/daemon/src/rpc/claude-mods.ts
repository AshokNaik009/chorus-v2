import type { ClaudeModsStatus } from '@leap-chorus/protocol'
import type { SessionRuntime } from '../runtime.js'
import { badRequest, optionalBoolean, optionalString, type Params } from './params.js'

export function claudeMods(
  runtime: SessionRuntime,
  params: Params,
  write: boolean
): ClaudeModsStatus {
  const workspaceId = optionalString(params, 'workspaceId') ?? runtime.state.activeWorkspaceId
  if (workspaceId === null || !runtime.state.workspaces.has(workspaceId)) {
    throw badRequest('Choose an existing workspace before configuring Claude mods')
  }
  if (!write) return runtime.claudeModsStatus(workspaceId)
  const enabled = optionalBoolean(params, 'enabled')
  if (enabled === undefined) throw badRequest('`enabled` must be true or false')
  return runtime.setClaudeMods(workspaceId, enabled)
}
