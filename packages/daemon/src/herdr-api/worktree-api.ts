/**
 * herdr's `worktree.*` on its socket: Git worktree checkouts as workspaces.
 *
 * Ported from herdr's `src/app/api/worktrees.rs`, `worktrees/reads.rs`,
 * `worktrees/deferred.rs` and `src/worktree.rs`. A worktree workspace is an ordinary
 * workspace with *checkout provenance*: herdr's `Workspace.worktree_space`, which we keep
 * in the agent book (`AgentBook.setWorktree`) and show as `WorkspaceInfo.worktree`.
 * Shell navigation does not change it; `worktree.remove` reads it.
 *
 * What herdr calls a workspace's `git_space` (its identity cwd's repository) we compute
 * on demand from the first tab's root pane cwd, with `git rev-parse`; herdr caches it.
 *
 * Results, events, error codes and messages are herdr's: `worktree_list`,
 * `worktree_created`, `worktree_opened`, `worktree_removed`; `not_git_worktree`,
 * `linked_worktree_source`, `not_linked_worktree`, `worktree_not_found`,
 * `ambiguous_worktree_branch`, `worktree_operation_in_progress`,
 * `worktree_list_failed`, `worktree_create_failed`, `worktree_open_failed`,
 * `worktree_remove_failed`, `dirty_worktree_requires_force`.
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { WorkspaceRecord } from '@leap-chorus/protocol'
import * as model from '../rpc/session-model.js'
import { RequestError } from '../rpc/params.js'
import { gitEnv } from '../worktree.js'
import type { WorktreeMembership } from './agents.js'
import { worktreeCreatedEvent, worktreeOpenedEvent, worktreeRemovedEvent, workspaceUpdatedEvent } from './events.js'
import { publicWorkspaceId, resolveWorkspaceId } from './ids.js'
import type { HerdrContext } from './methods.js'
import { panesOf, Snapshot } from './shapes.js'

type Params = Record<string, unknown>
type Result = { type: string } & Record<string, unknown>

const fail = (code: string, message: string): RequestError => new RequestError(code, message)
const LINKED_SOURCE = 'New and open worktree actions start from the repo parent workspace.'

// ---- git ------------------------------------------------------------------------------

interface GitOutput { readonly ok: boolean; readonly code: number | null; readonly stdout: string; readonly stderr: string }

/** `git [-c safe.directory=ROOT] -C ROOT …`, herdr's `repository_git_args`. Never prompts. */
function git(root: string, args: readonly string[], trust: boolean, env: NodeJS.ProcessEnv = gitEnv()): Promise<GitOutput> {
  const argv = [...(trust ? ['-c', `safe.directory=${root}`] : []), '-C', root, ...args]
  return new Promise((done) => {
    execFile('git', argv, { encoding: 'utf8', env, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : null
      done({ ok: error === null, code, stdout: String(stdout), stderr: String(stderr) })
    })
  })
}

/** herdr's `run_worktree_command`: `LC_ALL=C`, because removal errors are classified by Git's English. */
async function runWorktreeCommand(root: string, args: readonly string[], trust: boolean): Promise<string | null> {
  const out = await git(root, args, trust, { ...gitEnv(), LC_ALL: 'C', LANG: 'C' })
  if (out.ok) return null
  const message = out.stderr.trim() || out.stdout.trim()
  return message.length > 0 ? message : `git failed with status ${out.code ?? 'unknown'}`
}

function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** herdr's `expand_tilde_path`. */
function expandTilde(path: string): string {
  const home = process.env['HOME'] ?? homedir()
  if (path === '~') return home
  if (path.startsWith('~/')) return join(home, path.slice(2))
  return path
}

function absoluteUserPath(path: string): string {
  const expanded = expandTilde(path)
  if (!isAbsolute(expanded)) throw fail('invalid_request', 'worktree path must be absolute')
  return expanded
}

/** herdr's `GitSpaceMetadata`. */
interface GitSpace {
  readonly key: string
  readonly checkoutKey: string
  readonly repoName: string
  readonly repoRoot: string
  readonly isLinkedWorktree: boolean
}

/** herdr's `git_space_metadata`: the repository a path is in, keyed by its common dir. */
async function gitSpace(path: string): Promise<GitSpace | null> {
  if (!existsSync(path)) return null
  const out = await git(path, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir'], false)
  if (!out.ok) return null
  const [top, gitDir, commonDir] = out.stdout.split('\n').map((line) => line.trim())
  if (top === undefined || top.length === 0 || gitDir === undefined || commonDir === undefined) return null
  const common = canonical(commonDir)
  // `.git` names the repo after its parent; a `.bare` container after the directory
  // holding it; a bare repository after itself (herdr's label path).
  const name = basename(common) === '.git' || basename(common) === '.bare' ? basename(dirname(common)) : basename(common)
  return {
    key: common,
    checkoutKey: canonical(top),
    repoName: name.length > 0 ? name : 'repo',
    repoRoot: top,
    isLinkedWorktree: canonical(gitDir) !== common
  }
}

/** herdr's `ExistingWorktree`, from `git worktree list --porcelain`. */
interface ExistingWorktree {
  readonly path: string
  readonly branch: string | null
  readonly isBare: boolean
  readonly isDetached: boolean
  readonly isPrunable: boolean
}

function parsePorcelain(output: string): ExistingWorktree[] {
  const entries: ExistingWorktree[] = []
  let current: { path?: string; branch: string | null; isBare: boolean; isDetached: boolean; isPrunable: boolean } = { branch: null, isBare: false, isDetached: false, isPrunable: false }
  const finish = (): void => {
    if (current.path !== undefined) entries.push({ path: current.path, branch: current.branch, isBare: current.isBare, isDetached: current.isDetached, isPrunable: current.isPrunable })
    current = { branch: null, isBare: false, isDetached: false, isPrunable: false }
  }
  for (const line of output.split('\n')) {
    if (line.trim().length === 0) {
      finish()
      continue
    }
    if (line.startsWith('worktree ')) current.path = line.slice('worktree '.length)
    else if (line.startsWith('branch ')) current.branch = line.slice('branch '.length).replace(/^refs\/heads\//u, '')
    else if (line === 'detached') current.isDetached = true
    else if (line === 'bare') current.isBare = true
    else if (line.startsWith('prunable')) current.isPrunable = true
  }
  finish()
  return entries
}

async function listWorktrees(repoRoot: string, trust: boolean): Promise<ExistingWorktree[]> {
  const out = await git(repoRoot, ['worktree', 'list', '--porcelain'], trust)
  if (out.ok) return parsePorcelain(out.stdout)
  const message = out.stderr.trim()
  throw fail('worktree_list_failed', message.length > 0 ? message : `git worktree list failed with status ${out.code ?? 'unknown'}`)
}

/** herdr's `git_branch`: the checked-out branch, or null when detached or gone. */
async function currentBranch(checkout: string): Promise<string | null> {
  if (!existsSync(checkout)) return null
  const out = await git(checkout, ['symbolic-ref', '--short', '-q', 'HEAD'], false)
  const branch = out.stdout.trim()
  return out.ok && branch.length > 0 ? branch : null
}

/** herdr's `generated_branch_slug`. */
function generatedBranch(seed: bigint): string {
  const adjectives = ['brave', 'calm', 'clear', 'green', 'lucky', 'quiet', 'rapid', 'silver']
  const nouns = ['river', 'cloud', 'field', 'forest', 'harbor', 'meadow', 'stone', 'valley']
  const adjective = adjectives[Number(seed % 8n)] as string
  const noun = nouns[Number((seed / 8n) % 8n)] as string
  const suffix = Number(seed & 0xffffn).toString(16).padStart(4, '0')
  return `worktree/${adjective}-${noun}-${suffix}`
}

/** herdr's `branch_to_path_slug`. */
function branchSlug(branch: string): string {
  let slug = ''
  let lastDash = false
  for (const ch of branch) {
    if (/^[A-Za-z0-9]$/u.test(ch)) {
      slug += ch.toLowerCase()
      lastDash = false
    } else if (!lastDash) {
      slug += '-'
      lastDash = true
    }
  }
  const trimmed = slug.replace(/^-+|-+$/gu, '')
  return trimmed.length > 0 ? trimmed : 'worktree'
}

function isDirtyRemoveError(message: string): boolean {
  const lower = message.toLowerCase()
  return (lower.includes('contains modified or untracked files') && lower.includes('use --force to delete it')) ||
    lower.includes('working trees containing submodules cannot be moved or removed')
}

function isNotWorkingTreeError(message: string): boolean {
  const lower = message.toLowerCase()
  return lower.includes('is not a working tree') || lower.includes('is not a worktree')
}

/** herdr's `run_worktree_remove_command_with_recovery`. */
async function removeWithRecovery(repoRoot: string, path: string, force: boolean, trust: boolean): Promise<string | null> {
  const error = await runWorktreeCommand(repoRoot, ['worktree', 'remove', ...(force ? ['--force'] : []), path], trust)
  if (error === null) return null
  if (!force || !isNotWorkingTreeError(error)) return error
  const listed = await listWorktrees(repoRoot, trust).catch(() => null)
  if (listed === null) return error
  if (listed.some((entry) => canonical(entry.path) === canonical(path))) return error
  if (existsSync(path)) {
    if (!(await leftoverMatchesRepo(repoRoot, path, trust))) return error
    try {
      rmSync(path, { recursive: true, force: true })
    } catch (removeError) {
      return `${error}; failed to remove leftover checkout ${path}: ${String(removeError)}`
    }
  }
  return null
}

async function leftoverMatchesRepo(repoRoot: string, path: string, trust: boolean): Promise<boolean> {
  let content: string
  try {
    content = readFileSync(join(path, '.git'), 'utf8')
  } catch {
    return false
  }
  const raw = content.trim()
  if (!raw.startsWith('gitdir:')) return false
  const gitdir = raw.slice('gitdir:'.length).trim()
  const absolute = isAbsolute(gitdir) ? gitdir : join(path, gitdir)
  const out = await git(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'], trust)
  if (!out.ok || out.stdout.trim().length === 0) return false
  return canonical(absolute).startsWith(canonical(join(out.stdout.trim(), 'worktrees')))
}

// ---- workspaces and their spaces ---------------------------------------------------

/** herdr's `WorktreeSource`. */
interface WorktreeSource {
  workspaceId: string | null
  readonly sourceCheckoutPath: string
  readonly sourceRepoRoot: string
  readonly repoKey: string
  readonly repoName: string
}

/** herdr's `resolved_identity_cwd`: the first tab's root pane cwd, else the workspace's. */
function identityCwd(s: Snapshot, workspace: WorkspaceRecord): string {
  const firstTab = s.tabsOf(workspace.workspaceId)[0]
  const root = firstTab === undefined ? undefined : s.pane(panesOf(firstTab.layout)[0] ?? '')
  return root !== undefined && root.cwd.length > 0 ? root.cwd : workspace.cwd
}

/** The per-request view herdr's App has in memory: workspaces, their spaces and memberships. */
class Workspaces {
  private readonly spaces = new Map<string, Promise<GitSpace | null>>()
  constructor(private readonly context: HerdrContext) {}

  snap(): Snapshot {
    return new Snapshot(this.context.model.runtime.snapshot(), this.context.agents)
  }

  membership(workspaceId: string): WorktreeMembership | null {
    return this.context.agents.worktreeOf(workspaceId)
  }

  /** herdr's `ws.git_space()`, computed rather than cached. */
  space(workspaceId: string): Promise<GitSpace | null> {
    let cached = this.spaces.get(workspaceId)
    if (cached === undefined) {
      const s = this.snap()
      const workspace = s.workspace(workspaceId)
      cached = workspace === undefined ? Promise.resolve(null) : gitSpace(identityCwd(s, workspace))
      this.spaces.set(workspaceId, cached)
    }
    return cached
  }

  order(): string[] {
    return this.snap().workspaces().map((workspace) => workspace.workspaceId)
  }

  /** herdr's `find_parent_workspace_by_key`. */
  async parentByKey(repoKey: string): Promise<string | null> {
    for (const id of this.order()) {
      const membership = this.membership(id)
      if (membership !== null && membership.repo_key === repoKey && !membership.is_linked_worktree) return id
      const space = await this.space(id)
      if (space !== null && space.key === repoKey && !space.isLinkedWorktree) return id
    }
    return null
  }

  /** herdr's `open_workspace_idx_for_checkout`. */
  async openForCheckout(checkoutPath: string): Promise<string | null> {
    const target = canonical(checkoutPath)
    const s = this.snap()
    for (const workspace of s.workspaces()) {
      const membership = this.membership(workspace.workspaceId)
      if (membership !== null) {
        // Explicit checkout provenance must not be overridden by shell navigation.
        if (canonical(membership.checkout_path) === target) return workspace.workspaceId
        continue
      }
      const space = await this.space(workspace.workspaceId)
      if (space !== null && space.checkoutKey === target) return workspace.workspaceId
      if (canonical(identityCwd(s, workspace)) === target) return workspace.workspaceId
    }
    return null
  }

  /** herdr's `set_worktree_membership`, with its `workspace_updated`. */
  setMembership(workspaceId: string, membership: WorktreeMembership, emitUpdate: boolean): void {
    if (!this.context.agents.setWorktree(workspaceId, membership) || !emitUpdate) return
    const s = this.snap()
    const record = s.workspace(workspaceId)
    if (record !== undefined) this.context.emit(workspaceUpdatedEvent(s.workspaceInfo(record)))
  }

  info(workspaceId: string) {
    const s = this.snap()
    const record = s.workspace(workspaceId)
    if (record === undefined) throw fail('workspace_not_found', `workspace ${workspaceId} not found`)
    return s.workspaceInfo(record)
  }

  /** The workspace, its active tab and that tab's root pane, as `worktree_created` names them. */
  opened(workspaceId: string): { workspace: unknown; tab: unknown; root_pane: unknown } {
    const s = this.snap()
    const record = s.workspace(workspaceId)
    const tab = record === undefined ? undefined : s.tab(record.activeTabId)
    const root = tab === undefined ? undefined : s.pane(panesOf(tab.layout)[0] ?? '')
    if (record === undefined || tab === undefined || root === undefined) throw fail('worktree_open_failed', 'opened worktree workspace has no active root pane')
    return { workspace: s.workspaceInfo(record), tab: s.tabInfo(tab), root_pane: s.paneInfo(root) }
  }

  create(path: string, focus: boolean, label?: string): string {
    try {
      const created = model.workspaceCreate(this.context.model, { cwd: path, focus, ...(label === undefined ? {} : { label }) })
      return created.workspaceId as string
    } catch (error) {
      throw fail('worktree_open_failed', error instanceof Error ? error.message : String(error))
    }
  }

  focus(workspaceId: string): void {
    model.workspaceFocus(this.context.model, { workspaceId })
  }
}

function membershipFor(source: WorktreeSource, checkoutPath: string, isLinked: boolean): WorktreeMembership {
  return {
    repo_key: source.repoKey,
    repo_name: source.repoName,
    repo_root: source.sourceRepoRoot,
    checkout_path: checkoutPath,
    is_linked_worktree: isLinked
  }
}

function sourceInfo(source: WorktreeSource): Record<string, unknown> {
  return {
    repo_key: source.repoKey,
    repo_name: source.repoName,
    repo_root: source.sourceRepoRoot,
    source_checkout_path: source.sourceCheckoutPath,
    ...(source.workspaceId === null ? {} : { source_workspace_id: publicWorkspaceId(source.workspaceId) })
  }
}

/** herdr's `worktree_info_for_entry`. */
async function infoForEntry(ws: Workspaces, source: WorktreeSource, entry: ExistingWorktree): Promise<Record<string, unknown>> {
  const open = await ws.openForCheckout(entry.path)
  return {
    path: entry.path,
    ...(entry.branch === null ? {} : { branch: entry.branch }),
    is_bare: entry.isBare,
    is_detached: entry.isDetached,
    is_prunable: entry.isPrunable,
    is_linked_worktree: canonical(entry.path) !== canonical(source.sourceRepoRoot),
    ...(open === null ? {} : { open_workspace_id: publicWorkspaceId(open) }),
    label: source.repoName
  }
}

/** herdr's `worktree_info_for_membership`. */
async function infoForMembership(membership: WorktreeMembership, openWorkspaceId: string | null): Promise<Record<string, unknown>> {
  const branch = await currentBranch(membership.checkout_path)
  return {
    path: membership.checkout_path,
    ...(branch === null ? {} : { branch }),
    is_bare: false,
    is_detached: branch === null,
    is_prunable: false,
    is_linked_worktree: membership.is_linked_worktree,
    ...(openWorkspaceId === null ? {} : { open_workspace_id: publicWorkspaceId(openWorkspaceId) }),
    label: membership.repo_name
  }
}

// ---- params -----------------------------------------------------------------------------

function optStr(params: Params, key: string): string | undefined {
  const value = params[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw fail('invalid_request', `\`${key}\` must be a string`)
  return value
}
function optBool(params: Params, key: string): boolean | undefined {
  const value = params[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw fail('invalid_request', `\`${key}\` must be a boolean`)
  return value
}

function workspaceParam(context: HerdrContext, raw: string): string {
  try {
    return resolveWorkspaceId(context.model.runtime.snapshot(), raw)
  } catch {
    throw fail('workspace_not_found', `workspace ${raw} not found`)
  }
}

/** herdr's `state.active.or(selected)`: the active workspace, else none. */
function activeWorkspace(context: HerdrContext): string {
  const active = context.model.runtime.snapshot().activeWorkspaceId
  if (active === null) throw fail('invalid_request', 'workspace_id or cwd is required when no workspace is active')
  return active
}

// ---- source resolution -------------------------------------------------------------------

/**
 * herdr's `capture_worktree_read_source` + `SourceInput::resolve` (list and open): the
 * repository to list, from a cwd, a workspace or the active workspace.
 */
async function resolveReadSource(context: HerdrContext, ws: Workspaces, params: Params, allowLinked: boolean, trust: boolean): Promise<WorktreeSource> {
  const rawWorkspace = optStr(params, 'workspace_id')
  const rawCwd = optStr(params, 'cwd')
  if (rawWorkspace !== undefined && rawCwd !== undefined) throw fail('invalid_request', 'only one of workspace_id or cwd may be supplied')
  let workspaceId: string | null = null
  let membership: WorktreeMembership | null = null
  let space: GitSpace | null = null
  if (rawCwd !== undefined) {
    space = await gitSpace(absoluteUserPath(rawCwd))
  } else {
    workspaceId = rawWorkspace === undefined ? activeWorkspace(context) : workspaceParam(context, rawWorkspace)
    membership = ws.membership(workspaceId)
    if (membership === null) space = await ws.space(workspaceId)
  }

  let source: WorktreeSource
  if (membership !== null) {
    if (membership.is_linked_worktree && !allowLinked) throw fail('linked_worktree_source', LINKED_SOURCE)
    if (membership.is_linked_worktree) workspaceId = null
    source = {
      workspaceId: null,
      sourceCheckoutPath: membership.is_linked_worktree ? membership.repo_root : membership.checkout_path,
      sourceRepoRoot: membership.repo_root,
      repoKey: membership.repo_key,
      repoName: membership.repo_name
    }
  } else {
    if (space === null) {
      throw fail('not_git_worktree', workspaceId !== null
        ? 'Herdr worktree actions require a workspace inside a Git work tree'
        : 'Herdr worktree actions require a path inside a Git work tree')
    }
    if (space.isLinkedWorktree) {
      if (!allowLinked) throw fail('linked_worktree_source', LINKED_SOURCE)
      workspaceId = null
    }
    const checkout = allowLinked ? await parentCheckoutPath(space, trust) : space.repoRoot
    source = { workspaceId: null, sourceCheckoutPath: checkout, sourceRepoRoot: checkout, repoKey: space.key, repoName: space.repoName }
  }

  // herdr re-resolves the source workspace after Git ran (`handle_api_worktree_read_finished`).
  source.workspaceId = workspaceId !== null && (await sourceStillMatches(ws, workspaceId, source))
    ? workspaceId
    : (await ws.parentByKey(source.repoKey)) ?? (await ws.openForCheckout(source.sourceCheckoutPath))
  return source
}

async function sourceStillMatches(ws: Workspaces, workspaceId: string, source: WorktreeSource): Promise<boolean> {
  const membership = ws.membership(workspaceId)
  if (membership !== null) {
    return !membership.is_linked_worktree && membership.repo_key === source.repoKey &&
      membership.repo_root === source.sourceRepoRoot && membership.checkout_path === source.sourceCheckoutPath
  }
  const space = await ws.space(workspaceId)
  return space !== null && !space.isLinkedWorktree && space.key === source.repoKey && space.repoRoot === source.sourceRepoRoot
}

/** herdr's `parent_checkout_path_for_space`: a linked checkout's primary tree. */
async function parentCheckoutPath(space: GitSpace, trust: boolean): Promise<string> {
  if (!space.isLinkedWorktree) return space.repoRoot
  const entries = await listWorktrees(space.repoRoot, trust).catch(() => [])
  for (const entry of entries) {
    const entrySpace = await gitSpace(entry.path)
    if (entrySpace !== null && entrySpace.key === space.key && !entrySpace.isLinkedWorktree) return entrySpace.repoRoot
  }
  return space.repoRoot
}

/** herdr's `resolve_worktree_source` (create): linked sources refused. */
async function resolveCreateSource(context: HerdrContext, ws: Workspaces, params: Params): Promise<WorktreeSource> {
  const rawWorkspace = optStr(params, 'workspace_id')
  const rawCwd = optStr(params, 'cwd')
  if (rawWorkspace !== undefined && rawCwd !== undefined) throw fail('invalid_request', 'only one of workspace_id or cwd may be supplied')
  if (rawCwd !== undefined) {
    const space = await gitSpace(absoluteUserPath(rawCwd))
    if (space === null) throw fail('not_git_worktree', 'Herdr worktree actions require a path inside a Git work tree')
    if (space.isLinkedWorktree) throw fail('linked_worktree_source', LINKED_SOURCE)
    return {
      workspaceId: (await ws.parentByKey(space.key)) ?? (await ws.openForCheckout(space.repoRoot)),
      sourceCheckoutPath: space.repoRoot,
      sourceRepoRoot: space.repoRoot,
      repoKey: space.key,
      repoName: space.repoName
    }
  }
  const workspaceId = rawWorkspace === undefined ? activeWorkspace(context) : workspaceParam(context, rawWorkspace)
  const membership = ws.membership(workspaceId)
  if (membership !== null) {
    if (membership.is_linked_worktree) throw fail('linked_worktree_source', LINKED_SOURCE)
    return {
      workspaceId,
      sourceCheckoutPath: membership.checkout_path,
      sourceRepoRoot: membership.repo_root,
      repoKey: membership.repo_key,
      repoName: membership.repo_name
    }
  }
  const space = await ws.space(workspaceId)
  if (space === null) throw fail('not_git_worktree', 'Herdr worktree actions require a workspace inside a Git work tree')
  if (space.isLinkedWorktree) throw fail('linked_worktree_source', LINKED_SOURCE)
  return { workspaceId, sourceCheckoutPath: space.repoRoot, sourceRepoRoot: space.repoRoot, repoKey: space.key, repoName: space.repoName }
}

/**
 * herdr's `ensure_source_parent_membership`: the repo's parent workspace, opened when
 * there is none, marked as the group's primary checkout. True when it was created. herdr
 * defers that workspace's `workspace_created` when the open targets it; ours comes from
 * the model diff as the workspace is made.
 */
async function ensureParent(ws: Workspaces, source: WorktreeSource): Promise<boolean> {
  if (source.workspaceId === null) source.workspaceId = await ws.parentByKey(source.repoKey)
  let created = false
  if (source.workspaceId === null) {
    source.workspaceId = ws.create(source.sourceCheckoutPath, false)
    created = true
  }
  ws.setMembership(source.workspaceId, membershipFor(source, source.sourceCheckoutPath, false), !created)
  return created
}

// ---- in-flight operations -------------------------------------------------------------------

/** herdr's `pending_api_worktree_creates` / `_removes`, per checkout and per workspace. */
const pendingCheckouts = new WeakMap<HerdrContext['agents'], Set<string>>()
function pending(context: HerdrContext): Set<string> {
  let set = pendingCheckouts.get(context.agents)
  if (set === undefined) {
    set = new Set()
    pendingCheckouts.set(context.agents, set)
  }
  return set
}
function inProgress(): RequestError {
  return fail('worktree_operation_in_progress', 'worktree operation is already in progress for this checkout')
}

// ---- methods ----------------------------------------------------------------------------------

export async function worktreeList(context: HerdrContext, params: Params): Promise<Result> {
  const trust = optBool(params, 'trust_repository') ?? false
  const ws = new Workspaces(context)
  const source = await resolveReadSource(context, ws, params, true, trust)
  const entries = await listWorktrees(source.sourceRepoRoot, trust)
  const worktrees = []
  for (const entry of entries) worktrees.push(await infoForEntry(ws, source, entry))
  return { type: 'worktree_list', source: sourceInfo(source), worktrees }
}

export async function worktreeOpen(context: HerdrContext, params: Params): Promise<Result> {
  const rawPath = optStr(params, 'path')
  const rawBranch = optStr(params, 'branch')
  if ((rawPath === undefined) === (rawBranch === undefined)) throw fail('invalid_request', 'exactly one of path or branch is required')
  const trust = optBool(params, 'trust_repository') ?? false
  const focus = optBool(params, 'focus') ?? false
  const label = optStr(params, 'label')
  const ws = new Workspaces(context)
  const source = await resolveReadSource(context, ws, params, false, trust)
  const entries = await listWorktrees(source.sourceRepoRoot, trust)
  const entry = findEntry(entries, rawPath, rawBranch)

  // herdr's `finish_worktree_open`.
  if (entry.isBare || entry.isPrunable) throw fail('worktree_not_found', 'worktree cannot be opened')
  const target = canonical(entry.path)
  const targetSpace = await gitSpace(entry.path)
  if (targetSpace === null || targetSpace.key !== source.repoKey || targetSpace.checkoutKey !== target) {
    throw fail('worktree_not_found', 'worktree checkout changed during discovery; retry the request')
  }
  const targetIsSource = target === canonical(source.sourceCheckoutPath)
  const alreadyOpen = await ws.openForCheckout(target)
  const createdSource = await ensureParent(ws, source)
  let workspaceId: string
  let created: boolean
  if (alreadyOpen !== null) {
    if (focus) ws.focus(alreadyOpen)
    workspaceId = alreadyOpen
    created = false
  } else if (targetIsSource) {
    workspaceId = source.workspaceId as string
    if (focus) ws.focus(workspaceId)
    created = createdSource
  } else {
    // A new workspace carries its label from the start, so `workspace_created` names it.
    workspaceId = ws.create(entry.path, focus, label)
    created = true
  }
  ws.setMembership(workspaceId, membershipFor(source, entry.path, target !== canonical(source.sourceRepoRoot)), !created)
  if (label !== undefined && !(created && !targetIsSource)) model.workspaceRename(context.model, { workspaceId, label })

  const worktree = await infoForEntry(ws, source, entry)
  context.emit(worktreeOpenedEvent(ws.info(workspaceId), worktree, alreadyOpen !== null))
  return { type: 'worktree_opened', ...ws.opened(workspaceId), worktree, already_open: alreadyOpen !== null }
}

/** herdr's `find_worktree_entry`. */
function findEntry(entries: readonly ExistingWorktree[], path: string | undefined, branch: string | undefined): ExistingWorktree {
  if (path !== undefined) {
    const expected = canonical(absoluteUserPath(path))
    const found = entries.find((entry) => canonical(entry.path) === expected)
    if (found === undefined) throw fail('worktree_not_found', 'worktree path not found')
    return found
  }
  const matches = entries.filter((entry) => !entry.isBare && !entry.isPrunable && !entry.isDetached && entry.branch === branch)
  if (matches.length === 0) throw fail('worktree_not_found', 'worktree branch not found')
  if (matches.length > 1) throw fail('ambiguous_worktree_branch', 'multiple worktrees matched branch')
  return matches[0] as ExistingWorktree
}

export async function worktreeCreate(context: HerdrContext, params: Params, worktreeDirectory: string): Promise<Result> {
  // herdr seeds the generated name with the clock in microseconds.
  const micros = BigInt(Date.now()) * 1000n + BigInt(Math.floor((performance.now() % 1) * 1000))
  const branch = (optStr(params, 'branch') ?? generatedBranch(micros)).trim()
  if (branch.length === 0) throw fail('invalid_request', 'branch is required')
  const base = optStr(params, 'base') ?? 'HEAD'
  const trust = optBool(params, 'trust_repository') ?? false
  const focus = optBool(params, 'focus') ?? false
  const label = optStr(params, 'label')
  const ws = new Workspaces(context)
  const source = await resolveCreateSource(context, ws, params)
  const rawPath = optStr(params, 'path')
  const checkoutPath = rawPath === undefined ? join(worktreeDirectory, source.repoName, branchSlug(branch)) : absoluteUserPath(rawPath)
  const key = canonical(checkoutPath)
  const busy = pending(context)
  if (busy.has(key)) throw inProgress()
  busy.add(key)
  try {
    try {
      mkdirSync(dirname(checkoutPath), { recursive: true })
    } catch (error) {
      throw fail('worktree_create_failed', String((error as Error).message ?? error))
    }
    // herdr's `run_worktree_add_command`: check out an existing local branch, else create it from `base`.
    const exists = await git(source.sourceCheckoutPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], trust)
    if (!exists.ok && exists.code !== 1) {
      throw fail('worktree_create_failed', exists.stderr.trim() || exists.stdout.trim() || `git show-ref failed with status ${exists.code ?? 'unknown'}`)
    }
    const addError = await runWorktreeCommand(
      source.sourceCheckoutPath,
      exists.ok ? ['worktree', 'add', checkoutPath, branch] : ['worktree', 'add', '-b', branch, checkoutPath, base],
      trust
    )
    if (addError !== null) throw fail('worktree_create_failed', addError)
  } finally {
    busy.delete(key)
  }

  // herdr's `handle_api_worktree_add_finished`.
  const sourceAgain = source.workspaceId !== null && ws.snap().workspace(source.workspaceId) !== undefined ? source.workspaceId : null
  source.workspaceId = sourceAgain
  await ensureParent(ws, source)
  const existing = await ws.openForCheckout(checkoutPath)
  let workspaceId: string
  let created: boolean
  if (existing !== null) {
    if (focus) ws.focus(existing)
    workspaceId = existing
    created = false
  } else {
    workspaceId = ws.create(resolve(checkoutPath), focus, label)
    created = true
  }
  ws.setMembership(workspaceId, membershipFor(source, checkoutPath, true), !created)
  if (label !== undefined && !created) model.workspaceRename(context.model, { workspaceId, label })
  const membership = ws.membership(workspaceId)
  if (membership === null) throw fail('worktree_open_failed', 'created worktree but failed to record workspace membership')
  const worktree = await infoForMembership(membership, workspaceId)
  context.emit(worktreeCreatedEvent(ws.info(workspaceId), worktree))
  return { type: 'worktree_created', ...ws.opened(workspaceId), worktree }
}

export async function worktreeRemove(context: HerdrContext, params: Params): Promise<Result> {
  const raw = params['workspace_id']
  if (typeof raw !== 'string' || raw.length === 0) throw fail('invalid_request', 'missing field `workspace_id`')
  const force = optBool(params, 'force') ?? false
  const trust = optBool(params, 'trust_repository') ?? false
  const workspaceId = workspaceParam(context, raw)
  const ws = new Workspaces(context)
  const space = ws.membership(workspaceId)
  if (space === null) throw fail('not_linked_worktree', 'workspace is not a Herdr-managed worktree checkout')
  if (!space.is_linked_worktree) throw fail('not_linked_worktree', 'workspace is not a linked worktree checkout')
  const key = canonical(space.checkout_path)
  const busy = pending(context)
  if (busy.has(key) || busy.has(`workspace:${workspaceId}`)) throw inProgress()

  // Snapshots before Git runs: the checkout (and its branch) are gone after.
  const workspaceSnapshot = ws.info(workspaceId)
  const worktree = await infoForMembership(space, null)
  busy.add(key)
  busy.add(`workspace:${workspaceId}`)
  let error: string | null
  try {
    error = await removeWithRecovery(space.repo_root, space.checkout_path, force, trust)
  } finally {
    busy.delete(key)
    busy.delete(`workspace:${workspaceId}`)
  }
  if (error !== null) {
    throw fail(!force && isDirtyRemoveError(error) ? 'dirty_worktree_requires_force' : 'worktree_remove_failed', error)
  }

  // herdr's `close_removed_linked_worktree_workspace`, when the workspace still is that checkout.
  const current = ws.membership(workspaceId)
  if (current !== null && current.is_linked_worktree && current.checkout_path === space.checkout_path && ws.snap().workspace(workspaceId) !== undefined) {
    const wasActive = context.model.runtime.snapshot().activeWorkspaceId === workspaceId
    model.workspaceClose(context.model, { workspaceId })
    // The removed checkout was in front: its group's primary workspace takes over.
    if (wasActive) {
      const parent = ws.order().find((id) => {
        const membership = ws.membership(id)
        return membership !== null && !membership.is_linked_worktree && membership.repo_key === space.repo_key
      })
      if (parent !== undefined) ws.focus(parent)
    }
  }
  context.emit(worktreeRemovedEvent(publicWorkspaceId(workspaceId), workspaceSnapshot, worktree, force))
  return { type: 'worktree_removed', workspace_id: publicWorkspaceId(workspaceId), path: space.checkout_path, forced: force }
}
