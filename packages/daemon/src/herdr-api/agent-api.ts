/**
 * herdr's agent methods and agent reports (`src/app/api/agents.rs`, `agent_view.rs`,
 * the `pane.report_*` handlers in `panes.rs`, `workspace.report_metadata` in
 * `workspaces.rs`), over our detection (`@leap-chorus/detect`, `SessionRuntime`'s hook
 * reports) and the per-terminal book in `agents.ts`.
 *
 * Targets follow herdr's `resolve_agent_target`: a pane id that hosts an agent, or a
 * unique live agent name. Bare agent kinds (`claude`) and terminal ids are not targets.
 *
 * Divergences, named:
 * - `agent.start` knows herdr's 24 agent kinds (`detect`'s `AGENTS`); anything else
 *   answers `unsupported_agent_kind`.
 * - Whether an agent still owns the foreground is our detection's verdict (the process
 *   poll), not a fresh foreground-job probe per request.
 * - `screen_detection_skipped` is always false: no integration of ours claims herdr's
 *   full-lifecycle hook authority.
 * - `resume_argv` is validated, kept with the session file, and run when a restored
 *   pane resumes its agent (`agent-resume.ts`).
 * - The agent view is kept and answered as herdr answers it; the TUI's sidebar does
 *   not apply it yet.
 */
import { AGENTS, detectionInput, explain, identifyAgent, loadStatus } from '@leap-chorus/detect'
import { LEGACY_PROTOCOL } from '@leap-chorus/input'
import type { PaneRecord } from '@leap-chorus/protocol'
import * as model from '../rpc/session-model.js'
import { RequestError } from '../rpc/params.js'
import {
  acceptSequence,
  DEFAULT_AGENT_START_TIMEOUT_MS,
  AGENT_START_SETTLE_MS,
  INVALID_AGENT_NAME_MESSAGE,
  liveAgent,
  MAX_AGENT_START_TIMEOUT_MS,
  MAX_TOKEN_KEYS_PER_RESOURCE,
  normalizeAgentLabel,
  normalizeMetadataSource,
  normalizeStateLabels,
  normalizeTokens,
  normalizeTtl,
  presentationText,
  sequenceFresh,
  validAgentName,
  type AgentSessionInfo
} from './agents.js'
import { resolvePaneId, resolveWorkspaceId } from './ids.js'
import { encodeKeyCombos } from './keys.js'
import { readPane, type HerdrContext } from './methods.js'
import { processInfo } from './process-info.js'
import { Snapshot } from './shapes.js'

type Params = Record<string, unknown>
type Result = { type: string } & Record<string, unknown>

/** herdr's `AGENT_PROMPT_SUBMIT_DELAY`: Enter goes this long after the text. */
export const AGENT_PROMPT_SUBMIT_DELAY_MS = 300

const invalid = (message: string) => new RequestError('invalid_request', message)
function str(params: Params, key: string): string {
  const value = params[key]
  if (typeof value !== 'string') throw invalid(`missing field \`${key}\``)
  return value
}
function optStr(params: Params, key: string): string | undefined {
  const value = params[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw invalid(`\`${key}\` must be a string`)
  return value
}
function optSeq(params: Params): number | undefined {
  const value = params['seq']
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw invalid('`seq` must be a non-negative integer')
  return value
}
function optBool(params: Params, key: string): boolean {
  const value = params[key]
  if (value === undefined || value === null) return false
  if (typeof value !== 'boolean') throw invalid(`\`${key}\` must be a boolean`)
  return value
}

function snapOf(context: HerdrContext): Snapshot {
  return new Snapshot(context.model.runtime.snapshot(), context.agents)
}
function liveSession(context: HerdrContext, pane: PaneRecord) {
  const live = pane.sessionId === null ? undefined : context.model.sessions.get(pane.sessionId)
  return live !== undefined && live.alive ? live : undefined
}

// ---- targets and AgentInfo --------------------------------------------------------

/** herdr's `AgentInfo` for a pane. Optional fields herdr skips when empty are skipped. */
export function agentInfoFor(context: HerdrContext, paneId: string): Record<string, unknown> | undefined {
  const s = snapOf(context)
  const pane = s.pane(paneId)
  if (pane === undefined || s.tabFor(paneId) === undefined) return undefined
  const info = s.paneInfo(pane)
  const extras = context.agents.extras(pane)
  return {
    terminal_id: info.terminal_id,
    ...(extras.name === null ? {} : { name: extras.name }),
    agent: info.agent,
    title: info.title,
    terminal_title: info.terminal_title,
    ...(info.display_agent === undefined ? {} : { display_agent: info.display_agent }),
    agent_status: info.agent_status,
    screen_detection_skipped: false,
    ...(info.state_labels === undefined ? {} : { state_labels: info.state_labels }),
    ...(info.tokens === undefined ? {} : { tokens: info.tokens }),
    ...(info.agent_session === undefined ? {} : { agent_session: info.agent_session }),
    workspace_id: info.workspace_id,
    tab_id: info.tab_id,
    pane_id: info.pane_id,
    focused: info.focused,
    launch_pending: extras.launchPending,
    interactive_ready: extras.interactiveReady,
    state_change_seq: extras.stateChangeSeq,
    ...(extras.completionSeq === null ? {} : { completion_seq: extras.completionSeq }),
    cwd: info.cwd,
    revision: info.revision
  }
}

function agentInfoOrMissing(context: HerdrContext, paneId: string, target: string): Record<string, unknown> {
  const info = agentInfoFor(context, paneId)
  if (info === undefined) throw notFound(target)
  return info
}

const notFound = (target: string) => new RequestError('agent_not_found', `agent target ${target} not found`)
const notReady = (target: string) => new RequestError('agent_not_ready', `agent ${target} is not an active named agent`)

function candidates(context: HerdrContext, panes: readonly PaneRecord[]): string {
  return panes.flatMap((pane) => {
    const info = agentInfoFor(context, pane.paneId)
    if (info === undefined) return []
    const status = String(info['agent_status'])
    return [`terminal_id=${String(info['terminal_id'])} pane_id=${String(info['pane_id'])} workspace_id=${String(info['workspace_id'])} tab_id=${String(info['tab_id'])} cwd=${String(info['cwd'] ?? 'unknown')} status=${status[0]?.toUpperCase()}${status.slice(1)}`]
  }).join('; ')
}

/** herdr's `resolve_agent_target`: a pane hosting an agent, or a unique live name. */
export function resolveAgentTarget(context: HerdrContext, target: string): PaneRecord {
  const s = snapOf(context)
  try {
    const pane = s.pane(resolvePaneId(s.state, target))
    if (pane !== undefined && s.tabFor(pane.paneId) !== undefined && context.agents.isAgent(pane)) return pane
  } catch {
    // Not a pane id: try it as a name.
  }
  const named = s.state.panes.filter((pane) => s.tabFor(pane.paneId) !== undefined && context.agents.extras(pane).name === target)
  if (named.length > 1) throw new RequestError('agent_target_ambiguous', `agent target ${target} is ambiguous; candidates: ${candidates(context, named)}`)
  if (named.length === 1) return named[0] as PaneRecord
  throw notFound(target)
}

function nameTaken(context: HerdrContext, name: string, holders: readonly PaneRecord[]): RequestError {
  return new RequestError('agent_name_taken', `agent name ${name} is already used; candidates: ${candidates(context, holders)}`)
}

// ---- agent.list / get / focus / rename --------------------------------------------

export function agentList(context: HerdrContext): Result {
  const s = snapOf(context)
  const agents = s.workspaces()
    .flatMap((workspace) => s.panesOf(workspace.workspaceId))
    .filter((pane) => context.agents.isAgent(pane))
    .flatMap((pane) => agentInfoFor(context, pane.paneId) ?? [])
  return { type: 'agent_list', agents }
}

export function agentGet(context: HerdrContext, params: Params): Result {
  const target = str(params, 'target')
  return { type: 'agent_info', agent: agentInfoOrMissing(context, resolveAgentTarget(context, target).paneId, target) }
}

export function agentFocus(context: HerdrContext, params: Params): Result {
  const target = str(params, 'target')
  const pane = resolveAgentTarget(context, target)
  model.paneFocus(context.model, { paneId: pane.paneId })
  return { type: 'agent_info', agent: agentInfoOrMissing(context, pane.paneId, target) }
}

/** herdr's `rename_agent_target`. A name does not touch the pane's label. */
export function agentRename(context: HerdrContext, params: Params): Result {
  const target = str(params, 'target')
  const raw = optStr(params, 'name')
  const pane = resolveAgentTarget(context, target)
  if (raw !== undefined && !validAgentName(raw)) throw new RequestError('invalid_agent_name', INVALID_AGENT_NAME_MESSAGE)
  if (raw !== undefined) {
    const holders = context.agents.nameHolders(context.model.runtime.snapshot(), raw, pane.paneId)
    if (holders.length > 0) throw nameTaken(context, raw, holders)
  }
  if (context.agents.launchPending(pane)) throw new RequestError('agent_launch_pending', 'agent name cannot change while startup is pending')
  if (liveAgent(pane) === null) throw new RequestError('agent_not_found', 'agent target does not currently host an agent')
  context.agents.setName(pane, raw ?? null)
  context.notify({ panes: [pane.paneId] })
  return { type: 'agent_info', agent: agentInfoOrMissing(context, pane.paneId, target) }
}

// ---- agent.read / explain / send_keys ---------------------------------------------

export function agentRead(context: HerdrContext, params: Params): Result {
  const target = str(params, 'target')
  const pane = resolveAgentTarget(context, target)
  const result = readPane(context, { ...params, pane_id: pane.paneId })
  // herdr's `handle_agent_read` answers revision 0.
  return { type: 'pane_read', read: { ...(result['read'] as Record<string, unknown>), revision: 0 } }
}

export async function agentExplain(context: HerdrContext, params: Params): Promise<Result> {
  const target = str(params, 'target')
  const pane = resolveAgentTarget(context, target)
  const input = context.model.runtime.detectionInputFor(pane.paneId)
  if (input === null) throw notFound(target)
  const label = liveAgent(pane) ?? pane.agent ?? null
  if (label === null) {
    throw new RequestError('agent_explain_unavailable', `agent target ${target} does not have a detected agent label`)
  }
  const loaded = context.model.runtime.detector.registry.get(label)
  if (loaded === null) {
    return {
      type: 'agent_explain',
      explain: {
        agent: label, state: 'unknown', manifest_source: null, manifest_version: null, cached_remote_version: null,
        local_override_shadowing_remote: false, remote_update_status: null, remote_update_error: null, matched_rule: null,
        visible_idle: false, visible_blocker: false, visible_working: false, screen_detection_skipped: false,
        skip_state_update: false, skipped_update_reason: null, fallback_reason: null,
        warning: `no detection manifest for agent ${label}`, evaluated_rules: []
      }
    }
  }
  const explained = explain(loaded.compiled, detectionInput({ screen: input.screen, oscTitle: input.oscTitle ?? '', oscProgress: input.oscProgress ?? '' }))
  const remoteRoot = context.model.runtime.detector.registry.remoteStateRoot
  const remote = remoteRoot === null ? undefined : loadStatus(remoteRoot).agents[label]
  const rules = new Map(loaded.compiled.manifest.rules.map((rule) => [rule.id, rule]))
  return {
    type: 'agent_explain',
    explain: {
      agent: label,
      state: explained.state,
      manifest_source: loaded.source === 'bundled' ? 'bundled' : loaded.source === 'remote' ? `remote:${loaded.path ?? ''}` : loaded.path,
      manifest_version: explained.manifestVersion,
      cached_remote_version: loaded.cachedRemoteVersion,
      local_override_shadowing_remote: loaded.localOverrideShadowingRemote,
      remote_update_status: remote?.lastResult ?? null,
      remote_update_error: remote?.lastError ?? null,
      matched_rule: explained.matchedRule === null ? null : { ...explained.matchedRule, state: rules.get(explained.matchedRule.id)?.state ?? explained.state },
      visible_idle: explained.visibleIdle,
      visible_blocker: explained.visibleBlocker,
      visible_working: explained.visibleWorking,
      screen_detection_skipped: false,
      skip_state_update: explained.skipStateUpdate,
      skipped_update_reason: explained.skippedUpdateReason,
      fallback_reason: explained.fallbackReason,
      warning: loaded.warning,
      evaluated_rules: explained.evaluatedRules.map((rule) => {
        const source = rules.get(rule.id)
        return {
          id: rule.id, priority: rule.priority, region: rule.region, state: rule.state, matched: rule.matched,
          evidence: {
            contains: source?.contains ?? [], regex: source?.regex ?? [], line_regex: source?.lineRegex ?? [],
            all_count: source?.all.length ?? 0, any_count: source?.any.length ?? 0, not_count: source?.not.length ?? 0,
            region_bytes: rule.regionBytes, region_preview: rule.regionPreview
          }
        }
      })
    }
  }
}

export function agentSendKeys(context: HerdrContext, params: Params): Result {
  const target = str(params, 'target')
  const keys = params['keys']
  if (!Array.isArray(keys) || keys.some((key) => typeof key !== 'string')) throw invalid('`keys` must be an array of strings')
  const pane = resolveAgentTarget(context, target)
  if (liveAgent(pane) === null) throw notReady(target)
  const live = liveSession(context, pane)
  if (live === undefined) throw notFound(target)
  // Every key is encoded before any byte is written, as herdr validates them all first.
  const bytes = encodeKeyCombos(keys as string[], live.snapshot().keyboard ?? LEGACY_PROTOCOL)
  live.write(bytes)
  return { type: 'ok' }
}

// ---- agent.prompt -----------------------------------------------------------------

/** herdr's `validate_agent_prompt`: every check that can refuse without writing. */
export function validatePrompt(context: HerdrContext, params: Params): { pane: PaneRecord; text: string; agent: Record<string, unknown> } {
  const target = str(params, 'target')
  const text = str(params, 'text')
  if (text.length === 0) throw new RequestError('empty_agent_prompt', 'agent prompt must not be empty')
  const pane = resolveAgentTarget(context, target)
  if (pane.sessionId === null) throw notFound(target)
  if (pane.agentStatus === 'blocked') throw new RequestError('agent_blocked', `agent ${target} is blocked and requires interactive input`)
  if (liveAgent(pane) === null || context.agents.launchPending(pane)) throw notReady(target)
  if (liveSession(context, pane) === undefined) throw notFound(target)
  return { pane, text, agent: agentInfoOrMissing(context, pane.paneId, target) }
}

/** The text (bracketed when the pane asked for it), then Enter after herdr's delay. */
export async function submitPrompt(context: HerdrContext, pane: PaneRecord, text: string): Promise<void> {
  const live = liveSession(context, pane)
  if (live === undefined) throw new RequestError('agent_prompt_failed', 'pane has no running terminal')
  const keyboard = live.snapshot().keyboard ?? LEGACY_PROTOCOL
  live.write(Buffer.from(keyboard.bracketedPaste ? `\x1b[200~${text}\x1b[201~` : text, 'utf8'))
  await new Promise((resolve) => setTimeout(resolve, AGENT_PROMPT_SUBMIT_DELAY_MS))
  const after = liveSession(context, pane)
  if (after === undefined) throw new RequestError('agent_prompt_failed', 'pane terminal exited before submission')
  after.write(encodeKeyCombos(['enter'], after.snapshot().keyboard ?? LEGACY_PROTOCOL))
}

// ---- agent.start ------------------------------------------------------------------

/** POSIX quoting, as herdr's `interactive_shell_command` writes it for a POSIX shell. */
function shellWord(arg: string): string {
  if (/^[A-Za-z0-9@%+=:,./_-]+$/u.test(arg)) return arg
  return `'${arg.replace(/'/gu, `'\\''`)}'`
}

/**
 * herdr's `start_agent`: type the agent's command into a pane that is sitting at its
 * shell prompt, and name it. Readiness is reconciled afterwards (`agents.ts`): the
 * launch is pending until the expected agent is detected idle in the same terminal.
 */
export async function agentStart(context: HerdrContext, params: Params): Promise<Result> {
  const name = str(params, 'name')
  if (!validAgentName(name)) throw new RequestError('invalid_agent_name', INVALID_AGENT_NAME_MESSAGE)
  const kindRaw = str(params, 'kind')
  const definition = identifyAgent(kindRaw.trim())
  if (definition === null || !AGENTS.includes(definition)) throw new RequestError('unsupported_agent_kind', `unsupported interactive agent kind ${kindRaw}`)
  const argsRaw = params['args'] ?? []
  if (!Array.isArray(argsRaw) || argsRaw.some((arg) => typeof arg !== 'string')) throw invalid('`args` must be an array of strings')
  const args = argsRaw as string[]
  if (args.some((arg) => /\p{Cc}/u.test(arg))) {
    throw new RequestError('invalid_agent_argument', 'agent arguments cannot be encoded safely for the target shell')
  }
  const state = context.model.runtime.snapshot()
  const holders = context.agents.nameHolders(state, name)
  if (holders.length > 0) throw nameTaken(context, name, holders)
  const paneRaw = str(params, 'pane_id')
  const paneMissing = new RequestError('agent_pane_not_found', `agent target pane ${paneRaw} not found`)
  let pane: PaneRecord | undefined
  try {
    pane = state.panes.find((candidate) => candidate.paneId === resolvePaneId(state, paneRaw))
  } catch {
    throw paneMissing
  }
  if (pane === undefined || pane.sessionId === null) throw paneMissing
  const busy = new RequestError('agent_pane_busy', `agent target pane ${paneRaw} is not an available shell`)
  if (context.agents.isAgent(pane) || context.agents.managedKind(pane) !== null) throw busy
  const live = liveSession(context, pane)
  if (live === undefined) throw new RequestError('agent_pane_unavailable', `agent target pane ${paneRaw} has no live terminal`)
  // herdr's `available_pane_shell`: the shell itself owns the terminal's foreground.
  const job = await processInfo(paneRaw, live.pid)
  if (job.shell_pid === undefined || job.foreground_process_group_id !== job.shell_pid) throw busy

  const argv = [definition.executable, ...args]
  const timeoutRaw = params['timeout_ms']
  if (timeoutRaw !== undefined && timeoutRaw !== null && (typeof timeoutRaw !== 'number' || !Number.isInteger(timeoutRaw) || timeoutRaw < 0)) {
    throw invalid('`timeout_ms` must be a non-negative integer')
  }
  const timeout = typeof timeoutRaw === 'number' ? timeoutRaw : DEFAULT_AGENT_START_TIMEOUT_MS
  if (timeout <= AGENT_START_SETTLE_MS || timeout > MAX_AGENT_START_TIMEOUT_MS) {
    throw new RequestError('invalid_agent_timeout', 'agent start timeout must be greater than 3000ms and at most 300000ms')
  }

  const current = context.model.runtime.snapshot().panes.find((candidate) => candidate.paneId === pane.paneId) ?? pane
  context.agents.beginManaged(current, name, definition.id, timeout)
  try {
    const keyboard = live.snapshot().keyboard ?? LEGACY_PROTOCOL
    const command = argv.map(shellWord).join(' ')
    live.write(Buffer.concat([
      Buffer.from(keyboard.bracketedPaste ? `\x1b[200~${command}\x1b[201~` : command, 'utf8'),
      encodeKeyCombos(['enter'], keyboard)
    ]))
  } catch (error) {
    context.agents.clearManaged(current)
    throw new RequestError('agent_start_input_failed', error instanceof Error ? error.message : String(error))
  }
  context.notify({ panes: [current.paneId] })
  const agent = agentInfoFor(context, current.paneId)
  if (agent === undefined) throw new RequestError('agent_pane_unavailable', `agent target pane ${paneRaw} has no live terminal`)
  return { type: 'agent_started', agent, argv }
}

// ---- agent.view -------------------------------------------------------------------

const BUILTIN_FIELDS = ['status', 'workspace_id', 'tab_id', 'pane_id', 'agent', 'seen', 'state_change_seq']
const BUILTIN_SORT_FIELDS = ['workspace_order', 'tab_order', 'pane_order', 'attention', 'status', 'agent', 'seen', 'state_change_seq']
const viewError = (message: string) => new RequestError('invalid_agent_view', message)

function viewSource(raw: unknown): string {
  const source = typeof raw === 'string' ? raw.trim() : ''
  if (source.length === 0 || [...source].length > 120 || !/^[A-Za-z0-9:._-]+$/u.test(source)) {
    throw viewError('agent view source must be non-empty, at most 120 characters, and contain only ASCII letters, digits, colon, dot, underscore, or hyphen')
  }
  return source
}

function viewToken(token: unknown): void {
  if (typeof token !== 'string' || token.length === 0 || token.length > 32 || !/^[A-Za-z0-9_-]+$/u.test(token)) {
    throw viewError(`invalid agent view token \`${String(token)}\``)
  }
}

function viewField(field: unknown, builtins: readonly string[]): string {
  if (typeof field === 'string') {
    if (!builtins.includes(field)) throw invalid(`unknown agent view field \`${field}\``)
    return field
  }
  if (typeof field === 'object' && field !== null && 'token' in field) {
    viewToken((field as Params)['token'])
    return 'token'
  }
  throw invalid('agent view field must be a builtin name or {token}')
}

/** herdr's `validate_field_value`. */
function viewValue(field: string, value: unknown): void {
  if (typeof value === 'object' && value !== null && !Array.isArray(value) && 'context' in value) {
    const context = (value as Params)['context']
    if (context !== 'current_workspace_id' && context !== 'current_tab_id') throw invalid('unknown agent view context')
    if ((field === 'workspace_id' && context === 'current_workspace_id') || (field === 'tab_id' && context === 'current_tab_id')) return
    throw viewError('agent view context type does not match the selected field')
  }
  if (field === 'seen' && typeof value === 'boolean') return
  if (field === 'state_change_seq' && typeof value === 'number' && Number.isInteger(value) && value >= 0) return
  if (['status', 'workspace_id', 'tab_id', 'pane_id', 'agent', 'token'].includes(field) && typeof value === 'string') {
    if (field === 'status' && !['idle', 'working', 'blocked', 'done', 'unknown'].includes(value)) throw viewError(`unknown agent status \`${value}\``)
    return
  }
  throw viewError('agent view value type does not match the selected field')
}

function viewFilter(filter: unknown, depth: number, nodes: { count: number }): void {
  if (depth > 8) throw viewError('agent view filter may be nested at most 8 levels')
  nodes.count += 1
  if (nodes.count > 64) throw viewError('agent view filter may contain at most 64 nodes')
  if (typeof filter !== 'object' || filter === null || Array.isArray(filter)) throw invalid('agent view filter must be an object')
  const node = filter as Params
  switch (node['op']) {
    case 'all':
    case 'any': {
      const filters = node['filters']
      if (!Array.isArray(filters)) throw invalid('missing field `filters`')
      if (filters.length === 0) throw viewError('agent view all/any filters must not be empty')
      for (const inner of filters) viewFilter(inner, depth + 1, nodes)
      return
    }
    case 'not':
      viewFilter(node['filter'], depth + 1, nodes)
      return
    case 'eq':
      viewValue(viewField(node['field'], BUILTIN_FIELDS), node['value'])
      return
    case 'in': {
      const field = viewField(node['field'], BUILTIN_FIELDS)
      const values = node['values']
      if (!Array.isArray(values)) throw invalid('missing field `values`')
      if (values.length === 0 || values.length > 32) throw viewError('agent view in filters require 1 to 32 values')
      for (const value of values) viewValue(field, value)
      return
    }
    case 'exists':
      viewField(node['field'], BUILTIN_FIELDS)
      return
    default:
      throw invalid('agent view filter `op` must be all, any, not, eq, in or exists')
  }
}

export function agentViewSet(context: HerdrContext, params: Params): Result {
  const source = viewSource(params['source'])
  let label: string | null = null
  const rawLabel = params['label']
  if (rawLabel !== undefined && rawLabel !== null) {
    if (typeof rawLabel !== 'string') throw invalid('`label` must be a string')
    label = [...rawLabel.trim()].filter((ch) => !/\p{Cc}/u.test(ch)).join('')
    if (label.length === 0 || [...label].length > 32) throw viewError('agent view label must be non-empty and at most 32 characters')
  }
  const filter = params['filter'] ?? null
  if (filter !== null) viewFilter(filter, 1, { count: 0 })
  const sort = params['sort'] ?? []
  if (!Array.isArray(sort)) throw invalid('`sort` must be an array')
  if (sort.length > 8) throw viewError('agent view sort may contain at most 8 fields')
  for (const entry of sort) {
    if (typeof entry !== 'object' || entry === null) throw invalid('agent view sort entry must be an object')
    viewField((entry as Params)['field'], BUILTIN_SORT_FIELDS)
    const order = (entry as Params)['order']
    if (order !== undefined && order !== 'asc' && order !== 'desc') throw invalid('`order` must be asc or desc')
  }
  if (source.startsWith('plugin:')) {
    const pluginId = source.slice('plugin:'.length).trim()
    if (pluginId.length === 0 || [...pluginId].length > 120 || !/^[A-Za-z0-9:._-]+$/u.test(pluginId)) {
      throw viewError('plugin-owned agent view source has an invalid plugin id')
    }
    const plugin = context.plugin(pluginId)
    if (plugin === null) throw new RequestError('plugin_not_found', 'plugin not found')
    if (!plugin.enabled) throw new RequestError('plugin_disabled', 'plugin is disabled')
  }
  context.agents.view = { source, label, filter, sort }
  return { type: 'agent_view', active: true, source, ...(label === null ? {} : { label }) }
}

export function agentViewClear(context: HerdrContext, params: Params): Result {
  const raw = params['source']
  const source = raw === undefined || raw === null ? null : viewSource(raw)
  if (source === null || context.agents.view?.source === source) context.agents.view = null
  const active = context.agents.view
  return {
    type: 'agent_view',
    active: active !== null,
    ...(active === null ? {} : { source: active.source }),
    ...(active?.label == null ? {} : { label: active.label })
  }
}

// ---- pane reports -----------------------------------------------------------------

function reportedPane(context: HerdrContext, params: Params): PaneRecord {
  const raw = str(params, 'pane_id')
  const state = context.model.runtime.snapshot()
  let pane: PaneRecord | undefined
  try {
    const id = resolvePaneId(state, raw)
    pane = state.panes.find((candidate) => candidate.paneId === id)
  } catch {
    pane = undefined
  }
  if (pane === undefined) throw new RequestError('pane_not_found', `pane ${raw} not found`)
  return pane
}

function reportedAgent(params: Params, key = 'agent'): string {
  const agent = normalizeAgentLabel(params[key])
  if (agent === null) throw new RequestError('invalid_agent', 'agent label must not be empty')
  return agent
}

/** herdr's `validate_resume_argv`. */
function resumeArgv(params: Params): string[] | null {
  const raw = params['resume_argv']
  if (raw === undefined || raw === null) return null
  if (!Array.isArray(raw) || raw.some((arg) => typeof arg !== 'string')) throw invalid('`resume_argv` must be an array of strings')
  const argv = raw as string[]
  const fail = (message: string) => new RequestError('invalid_resume_argv', message)
  const command = argv[0]
  if (command === undefined) throw fail('resume_argv must not be empty')
  if (argv.length > 64) throw fail('resume_argv allows at most 64 arguments')
  if (argv.reduce((sum, arg) => sum + Buffer.byteLength(arg), 0) > 8192) throw fail('resume_argv allows at most 8192 bytes')
  if (argv.some((arg) => /\p{Cc}/u.test(arg))) throw fail('resume_argv must not contain control characters')
  if (argv.some((arg) => arg.includes("'"))) throw fail('resume_argv must not contain apostrophes')
  if (command.startsWith('-') || !/^[A-Za-z0-9_.-]+$/u.test(command)) throw fail('resume_argv must start with a plain command name, not a path')
  return argv
}

/** herdr's `session_ref_from_report`: an id wins over a path. */
function sessionRef(params: Params, source: string, agent: string): AgentSessionInfo | null {
  const id = optStr(params, 'agent_session_id')?.trim()
  if (id !== undefined && id.length > 0) return { source, agent, kind: 'id', value: id }
  const path = optStr(params, 'agent_session_path')?.trim()
  if (path !== undefined && path.length > 0) return { source, agent, kind: 'path', value: path }
  return null
}

const REPORT_STATES = ['idle', 'working', 'blocked', 'unknown'] as const

/** Keep the reported session and resume command; `resume_not_accepted` unless the source holds the pane. */
function recordSession(context: HerdrContext, pane: PaneRecord, source: string, agent: string, session: AgentSessionInfo | null, resume: string[] | null): void {
  if (resume !== null && context.model.runtime.hookReportFor(pane.paneId)?.source !== source) {
    throw new RequestError('resume_not_accepted', 'resume_argv requires the reporter to hold the pane; report its state with pane.report_agent first')
  }
  const fresh = context.model.runtime.snapshot().panes.find((candidate) => candidate.paneId === pane.paneId) ?? pane
  const entry = context.agents.entry(fresh)
  let changed = false
  if (session !== null && JSON.stringify(entry.session) !== JSON.stringify(session)) {
    entry.session = session
    changed = true
  }
  if (resume !== null) entry.resume = { source, agent, argv: resume }
  // Saved with the session file either way; the API's view changes only with the session.
  context.persist()
  if (changed) {
    entry.revision += 1
    context.notify({ panes: [pane.paneId] })
  }
}

/** herdr's `pane.report_agent`, through the same report path as our `agent.report`. */
export function paneReportAgent(context: HerdrContext, params: Params): Result {
  const pane = reportedPane(context, params)
  const agent = reportedAgent(params)
  const resume = resumeArgv(params)
  const source = str(params, 'source').trim()
  const state = str(params, 'state')
  if (!(REPORT_STATES as readonly string[]).includes(state)) throw invalid(`unknown variant \`${state}\`, expected one of idle, working, blocked, unknown`)
  const session = sessionRef(params, source, agent)
  const seq = optSeq(params)
  const accepted = context.model.runtime.noteAgentReport({
    paneId: pane.paneId,
    agent,
    state: state as (typeof REPORT_STATES)[number],
    source,
    ...(seq === undefined ? {} : { seq }),
    ...(session?.kind === 'id' ? { agentSessionId: session.value } : {})
  })
  // A stale report is accepted by the API and ignored by the pane, as herdr does.
  if (accepted) recordSession(context, pane, source, agent, session, resume)
  return { type: 'ok' }
}

/** herdr's `pane.report_agent_session`: session identity, no lifecycle state. */
export function paneReportAgentSession(context: HerdrContext, params: Params): Result {
  const pane = reportedPane(context, params)
  const agent = reportedAgent(params)
  const resume = resumeArgv(params)
  const source = str(params, 'source').trim()
  optStr(params, 'session_start_source')
  const session = sessionRef(params, source, agent)
  const seq = optSeq(params)
  const held = context.model.runtime.hookReportFor(pane.paneId)
  if (held !== null && held.source === source && seq !== undefined && seq <= held.seq) return { type: 'ok' }
  // Only the agent already in the pane gets the session id on the model; a session
  // report does not claim the pane for an agent that is not there.
  if (session?.kind === 'id' && (pane.agent ?? null) === agent) {
    context.model.runtime.noteAgentReport({ paneId: pane.paneId, agent, state: undefined, source, agentSessionId: session.value, ...(seq === undefined ? {} : { seq }) })
  }
  recordSession(context, pane, source, agent, session, resume)
  return { type: 'ok' }
}

export function paneReleaseAgent(context: HerdrContext, params: Params): Result {
  const pane = reportedPane(context, params)
  const agent = reportedAgent(params)
  const source = str(params, 'source').trim()
  const seq = optSeq(params)
  const released = context.model.runtime.releaseAgentReport(pane.paneId, { source, agent, ...(seq === undefined ? {} : { seq }) })
  // herdr: a name is cleared when its agent is released.
  if (released && context.agents.extras(pane).name !== null) {
    context.agents.setName(pane, null)
    context.notify({ panes: [pane.paneId] })
  }
  return { type: 'ok' }
}

export function paneClearAgentAuthority(context: HerdrContext, params: Params): Result {
  const pane = reportedPane(context, params)
  const source = optStr(params, 'source')?.trim()
  const seq = optSeq(params)
  context.model.runtime.releaseAgentReport(pane.paneId, { ...(source === undefined ? {} : { source }), ...(seq === undefined ? {} : { seq }) })
  return { type: 'ok' }
}

/** herdr's `handle_pane_report_metadata`, check for check. */
export function paneReportMetadata(context: HerdrContext, params: Params): Result {
  const pane = reportedPane(context, params)
  const agent = params['agent'] === undefined || params['agent'] === null ? null : reportedAgent(params)
  const source = normalizeMetadataSource(params['source'])
  const rawTokens = params['tokens']
  const hasTokens = rawTokens !== undefined && rawTokens !== null && typeof rawTokens === 'object' && Object.keys(rawTokens).length > 0
  const tokens = hasTokens ? normalizeTokens(rawTokens) : null
  const ttlMs = normalizeTtl(params['ttl_ms'])
  const title = presentationText(params['title'])
  const displayAgent = presentationText(params['display_agent'])
  const appliesRaw = params['applies_to_source']
  const appliesTo = appliesRaw === undefined || appliesRaw === null ? null : normalizeMetadataSource(appliesRaw)
  const stateLabels = normalizeStateLabels(params['state_labels'])
  const rawLabels = params['state_labels']
  const rawLabelsSet = typeof rawLabels === 'object' && rawLabels !== null && Object.keys(rawLabels).length > 0
  const clearTitle = optBool(params, 'clear_title')
  const clearDisplayAgent = optBool(params, 'clear_display_agent')
  const clearStateLabels = optBool(params, 'clear_state_labels')
  const titleSet = params['title'] !== undefined && params['title'] !== null
  const displaySet = params['display_agent'] !== undefined && params['display_agent'] !== null
  if ((titleSet && clearTitle) || (displaySet && clearDisplayAgent) || (rawLabelsSet && clearStateLabels)) {
    throw new RequestError('invalid_metadata_request', 'cannot set and clear the same metadata field')
  }
  if (title === null && displayAgent === null && stateLabels.size === 0 && tokens === null && !clearTitle && !clearDisplayAgent && !clearStateLabels) {
    throw new RequestError('invalid_metadata_request', 'missing metadata field to set or clear')
  }
  const presentationRequested = title !== null || displayAgent !== null || stateLabels.size > 0 || clearTitle || clearDisplayAgent || clearStateLabels
  const seq = optSeq(params)
  const entry = context.agents.entry(pane)
  // herdr's process-exit guard: a report naming an agent that has exited is ignored.
  const current = liveAgent(pane)
  if (agent !== null && current === null && (pane.agent ?? null) === agent) return { type: 'ok' }
  if (!sequenceFresh(entry.tokens.sequences, source, seq)) return { type: 'ok' }
  if (tokens !== null && entry.tokens.countAfter(tokens) > MAX_TOKEN_KEYS_PER_RESOURCE) {
    throw new RequestError('metadata_token_limit', `pane metadata may contain at most ${MAX_TOKEN_KEYS_PER_RESOURCE} tokens`)
  }
  if (!acceptSequence(entry.tokens.sequences, source, seq, 'pane')) return { type: 'ok' }
  // `--agent` and `--applies-to-source` guard the presentation, never the tokens.
  const holder = context.model.runtime.hookReportFor(pane.paneId)
  const guarded = (agent !== null && current !== agent) || (appliesTo !== null && holder?.source !== appliesTo)
  const changed = context.agents.reportMetadata(pane, {
    source, agent, title, displayAgent, stateLabels, clearTitle, clearDisplayAgent, clearStateLabels,
    tokens, ttlMs, presentation: presentationRequested && !guarded
  })
  if (changed) context.notify({ panes: [pane.paneId] })
  return { type: 'ok' }
}

/** herdr's `handle_workspace_report_metadata`: tokens on a workspace. */
export function workspaceReportMetadata(context: HerdrContext, params: Params): Result {
  const raw = str(params, 'workspace_id')
  let workspaceId: string
  try {
    workspaceId = resolveWorkspaceId(context.model.runtime.snapshot(), raw)
  } catch {
    throw new RequestError('workspace_not_found', `workspace ${raw} not found`)
  }
  const source = normalizeMetadataSource(params['source'])
  const ttlMs = normalizeTtl(params['ttl_ms'])
  const tokens = normalizeTokens(params['tokens'])
  const seq = optSeq(params)
  const store = context.agents.workspaceTokensFor(workspaceId)
  if (!sequenceFresh(store.sequences, source, seq)) return { type: 'ok' }
  if (store.countAfter(tokens) > MAX_TOKEN_KEYS_PER_RESOURCE) {
    throw new RequestError('metadata_token_limit', `workspace metadata may contain at most ${MAX_TOKEN_KEYS_PER_RESOURCE} tokens`)
  }
  if (!acceptSequence(store.sequences, source, seq, 'workspace')) return { type: 'ok' }
  if (store.patch(tokens, ttlMs, Date.now())) {
    context.agents.schedule()
    context.notify({ workspaces: [workspaceId] })
  }
  return { type: 'ok' }
}

