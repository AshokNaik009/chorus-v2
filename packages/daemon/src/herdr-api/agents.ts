/**
 * What herdr keeps per terminal for its agent API, and we have no other home for:
 * agent names, managed launches (`agent.start`), reported metadata (title, display
 * agent, state labels, tokens), the reported agent session, the state-change counter,
 * and the transient agent view (`agent.view.set`).
 *
 * herdr keeps these on its `TerminalState` (`src/terminal/state.rs`, `metadata.rs`)
 * and `Workspace` (`metadata_tokens`). Ours live here, beside the session model, keyed
 * by pane and pinned to the terminal (`sessionId`) they were recorded for: a pane whose
 * terminal is replaced starts empty, as herdr's new terminal does.
 *
 * What herdr saves with its session snapshot (`PaneSnapshot.agent_name`,
 * `managed_agent_kind`, `agent_session`, `agent_resume`; `WorkspaceSnapshot.worktree_space`)
 * is saved here too: `serialize` / `restore`, kept in the session file by the runtime.
 * Tokens and presentation metadata are not saved, as herdr's are not.
 */
import { identifyAgent } from '@leap-chorus/detect'
import type { PaneRecord, SessionStateSnapshot } from '@leap-chorus/protocol'
import { RequestError } from '../rpc/params.js'

// ---- herdr's limits (`src/app/api_helpers.rs`, `src/metadata_tokens.rs`, `agents.rs`) --

export const METADATA_TTL_MAX_MS = 86_400_000
const METADATA_SOURCE_MAX_CHARS = 80
const MAX_TOKEN_KEYS_PER_REQUEST = 16
export const MAX_TOKEN_KEYS_PER_RESOURCE = 32
const MAX_TOKEN_KEY_LEN = 32
const MAX_TOKEN_VALUE_LEN = 80
export const MAX_SEQUENCE_SOURCES = 32
export const AGENT_START_SETTLE_MS = 3_000
export const MAX_AGENT_START_TIMEOUT_MS = 300_000
export const DEFAULT_AGENT_START_TIMEOUT_MS = 30_000
export const INVALID_AGENT_NAME_MESSAGE =
  "agent name must start with a lowercase letter and contain only lowercase letters, digits, '-' or '_' (1-32 characters)"
const STATUSES = ['idle', 'working', 'blocked', 'done', 'unknown']

export function validAgentName(name: string): boolean {
  return /^[a-z][a-z0-9_-]{0,31}$/u.test(name)
}

/** herdr's `normalize_reported_agent_label`: trimmed, a known agent's canonical id. */
export function normalizeAgentLabel(agent: unknown): string | null {
  if (typeof agent !== 'string') return null
  const trimmed = agent.trim()
  if (trimmed.length === 0) return null
  return identifyAgent(trimmed)?.id ?? trimmed
}

export function normalizeMetadataSource(value: unknown): string {
  const source = typeof value === 'string' ? value.trim() : ''
  const fail = (message: string) => new RequestError('invalid_metadata_source', message)
  if (source.length === 0) throw fail('metadata source must not be empty')
  if ([...source].length > METADATA_SOURCE_MAX_CHARS) throw fail('metadata source must be 80 characters or fewer')
  if (!/^[A-Za-z0-9:._-]+$/u.test(source)) {
    throw fail('metadata source may contain only ASCII letters, digits, colon, dot, underscore, and hyphen')
  }
  return source
}

export function normalizeTtl(value: unknown): number | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw new RequestError('invalid_request', '`ttl_ms` must be a non-negative integer')
  if (value < 1) throw new RequestError('invalid_metadata_ttl', 'metadata ttl_ms must be at least 1')
  if (value > METADATA_TTL_MAX_MS) throw new RequestError('invalid_metadata_ttl', 'metadata ttl_ms must be 86400000 or less')
  return value
}

const stripControl = (value: string): string => [...value].filter((ch) => !/\p{Cc}/u.test(ch)).join('')

/** herdr's `normalize_metadata_tokens`: a value that normalizes to empty clears the key. */
export function normalizeTokens(raw: unknown): Map<string, string | null> {
  if (raw === undefined || raw === null) raw = {}
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new RequestError('invalid_request', '`tokens` must be an object')
  const entries = Object.entries(raw as Record<string, unknown>)
  const fail = (message: string) => new RequestError('invalid_metadata_token', message)
  if (entries.length === 0) throw fail('missing token to set or clear')
  if (entries.length > MAX_TOKEN_KEYS_PER_REQUEST) throw fail(`a metadata report may update at most ${MAX_TOKEN_KEYS_PER_REQUEST} tokens`)
  const out = new Map<string, string | null>()
  for (const [key, value] of entries) {
    if (key.length === 0 || key.length > MAX_TOKEN_KEY_LEN || !/^[A-Za-z0-9_-]+$/u.test(key)) throw fail(`invalid metadata token key: ${key}`)
    if (value !== null && typeof value !== 'string') throw new RequestError('invalid_request', `token \`${key}\` must be a string or null`)
    const normalized = value === null ? '' : [...stripControl(value.trim())].slice(0, MAX_TOKEN_VALUE_LEN).join('').trim()
    out.set(key, normalized.length === 0 ? null : normalized)
  }
  return out
}

/** herdr's `normalize_presentation_text`: trimmed, no control characters, 80 at most. */
export function presentationText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = [...stripControl(value.trim())].slice(0, 80).join('').trim()
  return normalized.length === 0 ? null : normalized
}

export function normalizeStateLabels(raw: unknown): Map<string, string> {
  const out = new Map<string, string>()
  if (raw === undefined || raw === null) return out
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new RequestError('invalid_request', '`state_labels` must be an object')
  for (const [status, label] of Object.entries(raw as Record<string, unknown>)) {
    const key = status.trim().toLowerCase()
    if (!STATUSES.includes(key)) throw new RequestError('invalid_state_label', `unknown state label: ${key}`)
    const text = presentationText(label)
    if (text !== null) out.set(key, text)
  }
  return out
}

// ---- tokens -----------------------------------------------------------------------

/** herdr's `MetadataTokens`: values with an optional per-key expiry. */
export class Tokens {
  private readonly entries = new Map<string, { value: string; expiresAt: number | null }>()
  /** Freshness per source (`metadata_tokens::accept_sequence`). */
  readonly sequences = new Map<string, number>()

  patch(patch: ReadonlyMap<string, string | null>, ttlMs: number | null, now: number): boolean {
    const expiresAt = ttlMs === null ? null : now + ttlMs
    let changed = false
    for (const [key, value] of patch) {
      if (value === null) {
        changed = this.entries.delete(key) || changed
        continue
      }
      const before = this.entries.get(key)
      if (before?.value !== value || before.expiresAt !== expiresAt) {
        this.entries.set(key, { value, expiresAt })
        changed = true
      }
    }
    return changed
  }

  countAfter(patch: ReadonlyMap<string, string | null>): number {
    const keys = new Set(this.entries.keys())
    for (const [key, value] of patch) {
      if (value === null) keys.delete(key)
      else keys.add(key)
    }
    return keys.size
  }

  values(): Record<string, string> {
    return Object.fromEntries([...this.entries].map(([key, entry]) => [key, entry.value]))
  }

  get size(): number {
    return this.entries.size
  }

  nextExpiry(): number | null {
    let next: number | null = null
    for (const entry of this.entries.values()) if (entry.expiresAt !== null && (next === null || entry.expiresAt < next)) next = entry.expiresAt
    return next
  }

  expire(now: number): boolean {
    let changed = false
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt !== null && entry.expiresAt <= now) {
        this.entries.delete(key)
        changed = true
      }
    }
    return changed
  }
}

/** herdr's `sequence_is_fresh` / `accept_sequence`. */
export function sequenceFresh(sequences: ReadonlyMap<string, number>, source: string, seq: number | undefined): boolean {
  if (seq === undefined) return true
  const last = sequences.get(source)
  return last === undefined || seq > last
}
export function acceptSequence(sequences: Map<string, number>, source: string, seq: number | undefined, resource: string): boolean {
  if (seq === undefined) return true
  if (!sequenceFresh(sequences, source, seq)) return false
  if (!sequences.has(source) && sequences.size >= MAX_SEQUENCE_SOURCES) {
    throw new RequestError('metadata_sequence_source_limit', `${resource} metadata may track at most ${MAX_SEQUENCE_SOURCES} sequenced sources`)
  }
  sequences.set(source, seq)
  return true
}

// ---- per-pane state ---------------------------------------------------------------

interface Stamped { value: string; at: number }

/** One source's display metadata (herdr's `AgentMetadata`). */
interface PaneMetadata {
  title: Stamped | null
  displayAgent: Stamped | null
  labels: Map<string, Stamped>
  expiresAt: number | null
  /** The agent the report was guarded to (`--agent`), or null. */
  agent: string | null
}

type ManagedPhase =
  | { readonly kind: 'pending'; readonly readyAfter: number | null; readonly deadline: number; readonly observed: boolean }
  | { readonly kind: 'blocked' }
  | { readonly kind: 'active' }

export interface AgentSessionInfo { source: string; agent: string; kind: 'id' | 'path'; value: string }

/** herdr's `ReportedAgentResume`: the command an agent's own integration said resumes it. */
export interface AgentResumeInfo { source: string; agent: string; argv: string[] }

/** herdr's `PaneSnapshot` agent fields, per pane id. */
export interface PersistedAgentPane {
  agentName?: string
  managedAgentKind?: string
  agentSession?: AgentSessionInfo
  agentResume?: AgentResumeInfo
}

/** The part of the book that survives a daemon restart. */
export interface PersistedAgentBook {
  panes: Record<string, PersistedAgentPane>
  worktrees: Record<string, WorktreeMembership>
}

/** herdr's `codex_prompt_ready`: codex's composer is on screen and it is done loading. */
export function codexPromptReady(screen: string): boolean {
  const recent = screen.split('\n').slice(-12).join('').replace(/\s+/gu, '')
  return recent.includes('›AskCodextodoanything') && !recent.includes('model:loading') && !recent.includes('Resumingsession')
}

interface PaneEntry {
  terminal: string | null
  name: string | null
  /** The agent label the name follows. */
  nameAgent: string | null
  managed: { kind: string; phase: ManagedPhase } | null
  metadata: Map<string, PaneMetadata>
  tokens: Tokens
  session: AgentSessionInfo | null
  resume: AgentResumeInfo | null
  /** The agent last seen live here; its exit is what ends `session` and `resume`. */
  liveSeen: string | null
  /**
   * Read back from the session file and not yet seen running. A restored pane still
   * carries the label of the agent that ran before the restart, and that label going
   * away at the first detection poll is not the agent exiting.
   */
  restored: boolean
  stateChangeSeq: number
  completionSeq: number | null
  lastStatus: string | null
  lastAgent: string | null
  revision: number
}

/** What the API shapes add to a pane or workspace from here. */
export interface PaneExtras {
  name: string | null
  title: string | null
  displayAgent: string | null
  stateLabels: Record<string, string>
  tokens: Record<string, string>
  session: AgentSessionInfo | null
  launchPending: boolean
  interactiveReady: boolean
  stateChangeSeq: number
  completionSeq: number | null
  revision: number
}

export interface AgentView { source: string; label: string | null; filter: unknown; sort: unknown[] }

/** Is an agent running in this pane now? Our `done` is the agent having exited. */
export function liveAgent(pane: PaneRecord | undefined): string | null {
  if (pane === undefined || (pane.agent ?? null) === null || pane.agentStatus === 'done' || pane.exited) return null
  return pane.agent ?? null
}

/** herdr's `WorktreeSpaceMembership`, as its API spells it (`WorkspaceWorktreeInfo`). */
export interface WorktreeMembership {
  readonly repo_key: string
  readonly repo_name: string
  readonly repo_root: string
  readonly checkout_path: string
  readonly is_linked_worktree: boolean
}

export class AgentBook {
  private readonly panes = new Map<string, PaneEntry>()
  private readonly workspaces = new Map<string, Tokens>()
  /**
   * herdr's `Workspace.worktree_space`: the Git checkout a workspace was opened for by
   * `worktree.*`, which shell navigation does not change. Dropped with the workspace.
   */
  private readonly worktreeSpaces = new Map<string, WorktreeMembership>()
  private seq = 0
  private timer: NodeJS.Timeout | null = null
  view: AgentView | null = null
  /** Called when a timer (a launch deadline, an expiry) changed something. */
  onWake: (() => void) | null = null
  /** The live screen of a pane, for codex's prompt-ready signal. Absent means never ready by screen. */
  screenOf: ((pane: PaneRecord) => string | null) | null = null
  /** The session id our own hook reported for a pane (`agent.report`), kept on the model. */
  reportedSessionOf: ((pane: PaneRecord) => string | null) | null = null

  constructor(private readonly now: () => number = Date.now) {}

  // ---- reads ----------------------------------------------------------------------

  /** herdr's `is_agent_terminal`: a name, or a live agent. */
  isAgent(pane: PaneRecord): boolean {
    return this.entryFor(pane)?.name != null || liveAgent(pane) !== null
  }

  extras(pane: PaneRecord): PaneExtras {
    const entry = this.entryFor(pane)
    const now = this.now()
    const current = liveAgent(pane)
    const valid = [...(entry?.metadata.values() ?? [])].filter((meta) =>
      (meta.expiresAt === null || meta.expiresAt > now) && (meta.agent === null || meta.agent === current))
    const newest = (pick: (meta: PaneMetadata) => Stamped | null): string | null => {
      let best: Stamped | null = null
      for (const meta of valid) {
        const stamped = pick(meta)
        if (stamped !== null && (best === null || stamped.at >= best.at)) best = stamped
      }
      return best?.value ?? null
    }
    const labels = valid.flatMap((meta) => [...meta.labels].map(([state, stamped]) => ({ state, ...stamped })))
    labels.sort((a, b) => a.at - b.at)
    return {
      name: entry?.name ?? null,
      title: newest((meta) => meta.title),
      displayAgent: newest((meta) => meta.displayAgent),
      stateLabels: Object.fromEntries(labels.map((label) => [label.state, label.value])),
      tokens: entry?.tokens.values() ?? {},
      session: entry?.session ?? null,
      launchPending: entry?.managed?.phase.kind === 'pending' || entry?.managed?.phase.kind === 'blocked',
      interactiveReady: entry?.managed?.phase.kind === 'active',
      stateChangeSeq: entry?.stateChangeSeq ?? 0,
      completionSeq: entry?.completionSeq ?? null,
      revision: entry?.revision ?? 0
    }
  }

  worktreeOf(workspaceId: string): WorktreeMembership | null {
    return this.worktreeSpaces.get(workspaceId) ?? null
  }

  /** Whether the membership changed (herdr's `set_worktree_membership`). */
  setWorktree(workspaceId: string, membership: WorktreeMembership): boolean {
    const before = this.worktreeSpaces.get(workspaceId)
    if (before !== undefined && JSON.stringify(before) === JSON.stringify(membership)) return false
    this.worktreeSpaces.set(workspaceId, membership)
    return true
  }

  workspaceTokens(workspaceId: string): Record<string, string> {
    return this.workspaces.get(workspaceId)?.values() ?? {}
  }

  managedKind(pane: PaneRecord): string | null {
    return this.entryFor(pane)?.managed?.kind ?? null
  }

  launchPending(pane: PaneRecord): boolean {
    const phase = this.entryFor(pane)?.managed?.phase.kind
    return phase === 'pending' || phase === 'blocked'
  }

  /** Panes named `name`, except the one given. */
  nameHolders(state: SessionStateSnapshot, name: string, exceptPaneId?: string): PaneRecord[] {
    return state.panes.filter((pane) => pane.paneId !== exceptPaneId && this.entryFor(pane)?.name === name)
  }

  // ---- writes ---------------------------------------------------------------------

  /** The entry for a pane's current terminal, made (or reset) on demand. */
  entry(pane: PaneRecord): PaneEntry {
    let entry = this.panes.get(pane.paneId)
    if (entry === undefined || entry.terminal !== pane.sessionId) {
      entry = {
        terminal: pane.sessionId, name: null, nameAgent: null, managed: null, metadata: new Map(), tokens: new Tokens(),
        session: null, resume: null, liveSeen: null, restored: false, stateChangeSeq: entry?.stateChangeSeq ?? 0, completionSeq: null,
        lastStatus: pane.agentStatus ?? null, lastAgent: pane.agent ?? null, revision: 0
      }
      this.panes.set(pane.paneId, entry)
    }
    return entry
  }

  setName(pane: PaneRecord, name: string | null): void {
    const entry = this.entry(pane)
    entry.name = name
    entry.nameAgent = name === null ? null : (liveAgent(pane) ?? entry.managed?.kind ?? null)
    entry.revision += 1
  }

  beginManaged(pane: PaneRecord, name: string, kind: string, timeoutMs: number): void {
    const entry = this.entry(pane)
    const now = this.now()
    entry.name = name
    entry.nameAgent = kind
    entry.managed = { kind, phase: { kind: 'pending', readyAfter: now + AGENT_START_SETTLE_MS, deadline: now + timeoutMs, observed: false } }
    entry.revision += 1
    this.schedule()
  }

  clearManaged(pane: PaneRecord): void {
    const entry = this.entry(pane)
    entry.name = null
    entry.nameAgent = null
    entry.managed = null
  }

  /** herdr's `pane.report_metadata` once validated: a token patch and a presentation patch. */
  reportMetadata(pane: PaneRecord, report: {
    source: string
    agent: string | null
    title: string | null
    displayAgent: string | null
    stateLabels: ReadonlyMap<string, string>
    clearTitle: boolean
    clearDisplayAgent: boolean
    clearStateLabels: boolean
    tokens: ReadonlyMap<string, string | null> | null
    ttlMs: number | null
    presentation: boolean
  }): boolean {
    const entry = this.entry(pane)
    const now = this.now()
    let changed = false
    if (report.tokens !== null) changed = entry.tokens.patch(report.tokens, report.ttlMs, now) || changed
    if (report.presentation) {
      const meta = entry.metadata.get(report.source) ?? { title: null, displayAgent: null, labels: new Map(), expiresAt: null, agent: null }
      if (report.clearTitle) meta.title = null
      if (report.title !== null) meta.title = { value: report.title, at: now }
      if (report.clearDisplayAgent) meta.displayAgent = null
      if (report.displayAgent !== null) meta.displayAgent = { value: report.displayAgent, at: now }
      if (report.clearStateLabels) meta.labels.clear()
      for (const [state, value] of report.stateLabels) meta.labels.set(state, { value, at: now })
      meta.expiresAt = report.ttlMs === null ? null : now + report.ttlMs
      meta.agent = report.agent
      if (meta.title === null && meta.displayAgent === null && meta.labels.size === 0) entry.metadata.delete(report.source)
      else entry.metadata.set(report.source, meta)
      changed = true
    }
    if (changed) entry.revision += 1
    this.schedule()
    return changed
  }

  workspaceTokensFor(workspaceId: string): Tokens {
    let tokens = this.workspaces.get(workspaceId)
    if (tokens === undefined) {
      tokens = new Tokens()
      this.workspaces.set(workspaceId, tokens)
    }
    return tokens
  }

  /** Something with an expiry was written: make sure a timer will see it. */
  schedule(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    let next: number | null = null
    const consider = (at: number | null): void => {
      if (at !== null && (next === null || at < next)) next = at
    }
    for (const entry of this.panes.values()) {
      consider(entry.tokens.nextExpiry())
      for (const meta of entry.metadata.values()) consider(meta.expiresAt)
      const phase = entry.managed?.phase
      if (phase?.kind === 'pending') consider(Math.min(phase.readyAfter ?? phase.deadline, phase.deadline))
      // Codex is ready on a screen signal, which no model change announces: look again soon.
      if (entry.managed?.kind === 'codex' && phase !== undefined && phase.kind !== 'active') consider(this.now() + 750)
    }
    for (const tokens of this.workspaces.values()) consider(tokens.nextExpiry())
    if (next === null) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.onWake?.()
    }, Math.max(0, (next as number) - this.now()) + 5)
    this.timer.unref()
  }

  dispose(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
  }

  // ---- reconciling with the model -------------------------------------------------

  /**
   * The model changed (or a timer fired): count state changes, follow names and
   * managed launches to the pane's current occupant, drop what expired. Returns the
   * panes and workspaces whose API view changed in ways the snapshot diff cannot see.
   */
  observe(state: SessionStateSnapshot): { panes: string[]; workspaces: string[] } {
    const now = this.now()
    const panes: string[] = []
    const workspaces: string[] = []
    const live = new Set(state.panes.map((pane) => pane.paneId))
    for (const id of this.panes.keys()) if (!live.has(id)) this.panes.delete(id)
    for (const id of this.workspaces.keys()) if (!state.workspaces.some((w) => w.workspaceId === id)) this.workspaces.delete(id)
    for (const id of this.worktreeSpaces.keys()) if (!state.workspaces.some((w) => w.workspaceId === id)) this.worktreeSpaces.delete(id)

    for (const pane of state.panes) {
      const before = this.panes.get(pane.paneId)
      const replaced = before !== undefined && before.terminal !== pane.sessionId
      const entry = this.entry(pane)
      let changed = replaced && (before.name !== null || before.tokens.size > 0 || before.metadata.size > 0)

      const status = pane.agentStatus ?? null
      const agent = pane.agent ?? null
      if (status !== entry.lastStatus || agent !== entry.lastAgent) {
        this.seq += 1
        entry.stateChangeSeq = this.seq
        if (entry.lastStatus === 'working' && (status === 'idle' || status === 'done')) entry.completionSeq = this.seq
        else if (status !== 'idle' && status !== 'done') entry.completionSeq = null
        entry.lastStatus = status
        entry.lastAgent = agent
      }

      changed = this.reconcileSession(pane, entry) || changed

      if (entry.managed !== null) changed = this.reconcileManaged(pane, entry, now) || changed
      else if (entry.name !== null) {
        // herdr: a name follows the occupant, and goes when that agent exits or is replaced.
        const current = liveAgent(pane)
        const gone = current === null && (agent === null || status === 'done' || pane.exited)
        if (gone || (current !== null && entry.nameAgent !== null && current !== entry.nameAgent)) {
          entry.name = null
          entry.nameAgent = null
          changed = true
        } else if (current !== null && entry.nameAgent === null) entry.nameAgent = current
      }

      if (entry.tokens.expire(now)) changed = true
      for (const [source, meta] of entry.metadata) {
        if (meta.expiresAt !== null && meta.expiresAt <= now) {
          entry.metadata.delete(source)
          changed = true
        }
      }
      if (changed) {
        entry.revision += 1
        panes.push(pane.paneId)
      }
    }
    for (const [id, tokens] of this.workspaces) if (tokens.expire(now)) workspaces.push(id)
    this.schedule()
    return { panes, workspaces }
  }

  /**
   * The session and resume command follow the agent they belong to (herdr's
   * `TerminalState` on a process exit, and `reconcile_reported_resume`): both go when
   * that agent exits or another takes the pane. A session our own hook reported
   * (`agent.report`, `reportedSessionOf`) is adopted under our source id.
   */
  private reconcileSession(pane: PaneRecord, entry: PaneEntry): boolean {
    const current = liveAgent(pane)
    let changed = false
    const drop = (agent: string): void => {
      if (entry.session?.agent === agent) {
        entry.session = null
        changed = true
      }
      if (entry.resume?.agent === agent) {
        entry.resume = null
        changed = true
      }
    }
    if (entry.restored) {
      // See `restored`: the saved label's process was never here, so nothing exited.
      if (current === null) {
        entry.restored = false
        entry.liveSeen = null
        return false
      }
      if (pane.agentStatus !== 'unknown') entry.restored = false
    } else if (entry.liveSeen !== null && current !== entry.liveSeen) drop(entry.liveSeen)
    if (current !== null) {
      if (entry.session !== null && entry.session.agent !== current) drop(entry.session.agent)
      if (entry.resume !== null && entry.resume.agent !== current) drop(entry.resume.agent)
      const reported = this.reportedSessionOf?.(pane) ?? null
      if (reported !== null && reported.length > 0 && (entry.session === null || entry.session.source === `leap-chorus:${current}`) && entry.session?.value !== reported) {
        entry.session = { source: `leap-chorus:${current}`, agent: current, kind: 'id', value: reported }
        changed = true
      }
    }
    if (!entry.restored) entry.liveSeen = current
    return changed
  }

  // ---- what survives a restart ------------------------------------------------------

  /** herdr's snapshot capture for the agent fields: panes that have something to save. */
  serialize(state: SessionStateSnapshot): PersistedAgentBook {
    const panes: Record<string, PersistedAgentPane> = {}
    for (const pane of state.panes) {
      const entry = this.entryFor(pane)
      if (entry === undefined) continue
      const saved: PersistedAgentPane = {
        ...(entry.name === null ? {} : { agentName: entry.name }),
        ...(entry.managed === null ? {} : { managedAgentKind: entry.managed.kind }),
        ...(entry.session === null ? {} : { agentSession: entry.session }),
        ...(entry.resume === null ? {} : { agentResume: entry.resume })
      }
      if (Object.keys(saved).length > 0) panes[pane.paneId] = saved
    }
    const worktrees: Record<string, WorktreeMembership> = {}
    for (const workspace of state.workspaces) {
      const membership = this.worktreeSpaces.get(workspace.workspaceId)
      if (membership !== undefined) worktrees[workspace.workspaceId] = membership
    }
    return { panes, worktrees }
  }

  /**
   * Read a saved book back onto the restored panes. Returns what was saved per pane, for
   * the resume pass: herdr restores a session and a resume command onto the terminal,
   * and a name only together with the managed launch that resumes it.
   */
  restore(raw: unknown, state: SessionStateSnapshot): Map<string, PersistedAgentPane> {
    const restored = new Map<string, PersistedAgentPane>()
    if (typeof raw !== 'object' || raw === null) return restored
    const document = raw as { panes?: unknown; worktrees?: unknown }
    const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0
    if (typeof document.worktrees === 'object' && document.worktrees !== null) {
      for (const workspace of state.workspaces) {
        const saved = (document.worktrees as Record<string, unknown>)[workspace.workspaceId] as Partial<WorktreeMembership> | undefined
        if (saved === undefined || saved === null || !text(saved.repo_key) || !text(saved.repo_name) || !text(saved.repo_root) || !text(saved.checkout_path)) continue
        this.worktreeSpaces.set(workspace.workspaceId, {
          repo_key: saved.repo_key, repo_name: saved.repo_name, repo_root: saved.repo_root,
          checkout_path: saved.checkout_path, is_linked_worktree: saved.is_linked_worktree === true
        })
      }
    }
    if (typeof document.panes !== 'object' || document.panes === null) return restored
    for (const pane of state.panes) {
      const saved = (document.panes as Record<string, unknown>)[pane.paneId] as Record<string, unknown> | undefined
      if (typeof saved !== 'object' || saved === null) continue
      const out: PersistedAgentPane = {}
      if (text(saved['agentName']) && validAgentName(saved['agentName'])) out.agentName = saved['agentName']
      if (text(saved['managedAgentKind'])) out.managedAgentKind = saved['managedAgentKind']
      const session = saved['agentSession'] as Partial<AgentSessionInfo> | undefined
      if (typeof session === 'object' && session !== null && text(session.source) && text(session.agent) && text(session.value) && (session.kind === 'id' || session.kind === 'path')) {
        out.agentSession = { source: session.source, agent: session.agent, kind: session.kind, value: session.value }
      }
      const resume = saved['agentResume'] as Partial<AgentResumeInfo> | undefined
      if (typeof resume === 'object' && resume !== null && text(resume.source) && text(resume.agent) && Array.isArray(resume.argv) && resume.argv.length > 0 && resume.argv.every((arg) => typeof arg === 'string')) {
        out.agentResume = { source: resume.source, agent: resume.agent, argv: [...resume.argv] }
      }
      if (Object.keys(out).length === 0) continue
      const entry = this.entry(pane)
      entry.session = out.agentSession ?? null
      entry.resume = out.agentResume ?? null
      entry.restored = true
      restored.set(pane.paneId, out)
    }
    return restored
  }

  /** A duplicate of a session another pane resumes: herdr restores no session onto it. */
  clearSaved(pane: PaneRecord): void {
    const entry = this.entryFor(pane)
    if (entry === undefined) return
    entry.session = null
    entry.resume = null
  }

  /** herdr's `reconcile_managed_agent_at`, over our detection. */
  private reconcileManaged(pane: PaneRecord, entry: PaneEntry, now: number): boolean {
    const managed = entry.managed
    if (managed === null) return false
    const known = liveAgent(pane)
    const status = pane.agentStatus ?? null
    const phase = managed.phase
    const observed = phase.kind === 'pending' ? phase.observed || known === managed.kind : false
    const clear = (): boolean => {
      entry.managed = null
      entry.name = null
      entry.nameAgent = null
      return true
    }
    if (pane.exited || (known !== null && known !== managed.kind) || (phase.kind === 'pending' && observed && known === null)) return clear()
    // herdr: idle, or codex showing its composer while detection still says unknown.
    const ready = known === managed.kind && (status === 'idle' ||
      (managed.kind === 'codex' && status === 'unknown' && codexPromptReady(this.screenOf?.(pane) ?? '')))
    if (phase.kind === 'blocked') {
      if (!ready) return false
      entry.managed = { kind: managed.kind, phase: { kind: 'active' } }
      return true
    }
    if (phase.kind === 'active') {
      // Active: the name now follows the agent like any other.
      if (known === null && (status === 'done' || pane.agent === null)) return clear()
      return false
    }
    if (known === managed.kind && status === 'blocked') {
      entry.managed = { kind: managed.kind, phase: { kind: 'blocked' } }
      return true
    }
    if (now >= phase.deadline) return clear()
    if (phase.readyAfter === null || now >= phase.readyAfter) {
      if (ready) {
        entry.managed = { kind: managed.kind, phase: { kind: 'active' } }
        return true
      }
      if (phase.readyAfter !== null) {
        entry.managed = { kind: managed.kind, phase: { ...phase, readyAfter: null, observed } }
        return true
      }
    }
    if (observed !== phase.observed) {
      entry.managed = { kind: managed.kind, phase: { ...phase, observed } }
      return true
    }
    return false
  }

  private entryFor(pane: PaneRecord): PaneEntry | undefined {
    const entry = this.panes.get(pane.paneId)
    return entry === undefined || entry.terminal !== pane.sessionId ? undefined : entry
  }
}
