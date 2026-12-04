/**
 * herdr's public ids, over ours.
 *
 * herdr addresses a workspace as `w<n>`, a tab as `w<n>:t<m>` and a pane as
 * `w<n>:p<m>` (`src/workspace.rs`). Ours are opaque random ids (`w-0822e461eb`), so
 * this file keeps herdr's numbers beside them, allocated the way herdr allocates them:
 *
 * - **Workspaces** take the next number from one counter for the whole process
 *   (`NEXT_WORKSPACE_ID`). A closed workspace's number is not reused while the daemon
 *   runs; after a restart the counter starts past the highest restored number
 *   (`reserve_workspace_ids`), so a number that was only ever closed can come back.
 * - **Tabs and panes** are numbered per workspace, each from its own counter starting
 *   at 1 (`next_public_tab_number`, `next_public_pane_number`). Closed numbers are not
 *   reused. A tab or pane that moves within its workspace keeps its number.
 * - **A pane moved to another workspace** takes the next number there, and its old
 *   public id keeps resolving to it until it closes (`public_pane_id_aliases`).
 * - **Restart.** The numbers and both per-workspace counters are written into the
 *   session file (herdr's `WorkspaceSnapshot.public_pane_numbers` & co.), so
 *   `w1:p3` is `w1:p3` again after the daemon restarts. A session file from before
 *   this existed is numbered fresh, in display order.
 * - **Encoding.** Numbers past 9 use herdr's alphabet (`encode_public_number`):
 *   `1`…`9`, `A`…`Z` without I, L, O, U, then `0`, then two digits.
 *
 * Accepted on input, as herdr accepts them (`src/app/ids.rs`): the public form, a
 * workspace's 1-based position (`1`, `w_1`), a tab's position within its workspace
 * (`w1:2`, `t_1_2`), a pane's `w1-3`; and, ours, the internal id bare (`p-acbd364b6f`)
 * or in the long form older builds printed (`w-0822e461eb:p-acbd364b6f`).
 */
import type { AppState } from '@leap-chorus/core'
import { paneIds } from '@leap-chorus/core'
import type { SessionStateSnapshot } from '@leap-chorus/protocol'
import { RequestError } from '../rpc/params.js'

const ALPHABET = '123456789ABCDEFGHJKMNPQRSTVWXYZ0'

/** herdr's `encode_public_number`: bijective base 32 over `ALPHABET`. */
export function encodePublicNumber(value: number): string {
  if (value <= 0) return '0'
  let out = ''
  let rest = value
  while (rest > 0) {
    out = ALPHABET[(rest - 1) % ALPHABET.length] + out
    rest = Math.floor((rest - 1) / ALPHABET.length)
  }
  return out
}

/** herdr's `decode_public_number`. */
export function decodePublicNumber(text: string): number | null {
  if (text.length === 0) return null
  let value = 0
  for (const ch of text) {
    const digit = ALPHABET.indexOf(ch)
    if (digit < 0) return null
    value = value * ALPHABET.length + digit + 1
    if (!Number.isSafeInteger(value)) return null
  }
  return value
}

interface WorkspaceNumbers {
  number: number
  nextTab: number
  nextPane: number
  /** Current numbers, by our id. */
  readonly tabNumber: Map<string, number>
  readonly paneNumber: Map<string, number>
  /** Every number this workspace handed out, never removed: how an alias resolves. */
  readonly tabByNumber: Map<number, string>
  readonly paneByNumber: Map<number, string>
}

/** What the session file keeps, per live workspace. */
export interface PersistedPublicIds {
  readonly workspaces: Readonly<Record<string, {
    readonly number: number
    readonly nextTab: number
    readonly nextPane: number
    readonly tabs: Readonly<Record<string, number>>
    readonly panes: Readonly<Record<string, number>>
  }>>
}

/**
 * The numbers of one session. Owned by `SessionRuntime`; synced lazily against its
 * state whenever the revision moved, so an id is numbered before anything reads it.
 */
export class PublicIds {
  private nextWorkspace = 1
  private readonly workspaces = new Map<string, WorkspaceNumbers>()
  private readonly workspaceByNumber = new Map<number, string>()
  /** Which workspace each tab and pane was last numbered in. */
  private readonly tabHome = new Map<string, string>()
  private readonly paneHome = new Map<string, string>()
  private syncedRevision = -1

  constructor(private readonly state: () => AppState, persisted?: unknown) {
    if (persisted !== undefined) this.load(persisted)
  }

  /** Number whatever is new since the last look. Cheap when nothing changed. */
  sync(force = false): void {
    const state = this.state()
    if (!force && state.revision === this.syncedRevision) return
    this.syncedRevision = state.revision
    for (const workspace of state.orderedWorkspaces()) {
      let numbers = this.workspaces.get(workspace.id)
      if (numbers === undefined) {
        numbers = this.addWorkspace(workspace.id, this.nextWorkspace)
      }
      for (const tab of state.tabsOf(workspace.id)) {
        if (this.tabHome.get(tab.id) !== workspace.id || !numbers.tabNumber.has(tab.id)) {
          const previous = this.tabHome.get(tab.id)
          if (previous !== undefined) this.workspaces.get(previous)?.tabNumber.delete(tab.id)
          const n = numbers.nextTab++
          numbers.tabNumber.set(tab.id, n)
          numbers.tabByNumber.set(n, tab.id)
          this.tabHome.set(tab.id, workspace.id)
        }
        for (const paneId of paneIds(tab.layout)) {
          if (this.paneHome.get(paneId) === workspace.id && numbers.paneNumber.has(paneId)) continue
          // New here, or moved in from another workspace: the old workspace keeps its
          // `paneByNumber` entry, which is the alias.
          const previous = this.paneHome.get(paneId)
          if (previous !== undefined) this.workspaces.get(previous)?.paneNumber.delete(paneId)
          const n = numbers.nextPane++
          numbers.paneNumber.set(paneId, n)
          numbers.paneByNumber.set(n, paneId)
          this.paneHome.set(paneId, workspace.id)
        }
      }
    }
  }

  private addWorkspace(id: string, number: number): WorkspaceNumbers {
    const numbers: WorkspaceNumbers = {
      number,
      nextTab: 1,
      nextPane: 1,
      tabNumber: new Map(),
      paneNumber: new Map(),
      tabByNumber: new Map(),
      paneByNumber: new Map()
    }
    this.workspaces.set(id, numbers)
    this.workspaceByNumber.set(number, id)
    this.nextWorkspace = Math.max(this.nextWorkspace, number + 1)
    return numbers
  }

  private load(persisted: unknown): void {
    if (!isRecord(persisted) || !isRecord(persisted['workspaces'])) return
    for (const [id, raw] of Object.entries(persisted['workspaces'])) {
      if (!isRecord(raw) || !isCount(raw['number']) || this.workspaceByNumber.has(raw['number'])) continue
      const numbers = this.addWorkspace(id, raw['number'])
      const tabs = isRecord(raw['tabs']) ? raw['tabs'] : {}
      const panes = isRecord(raw['panes']) ? raw['panes'] : {}
      for (const [tabId, n] of Object.entries(tabs)) {
        if (!isCount(n) || numbers.tabByNumber.has(n)) continue
        numbers.tabNumber.set(tabId, n)
        numbers.tabByNumber.set(n, tabId)
        this.tabHome.set(tabId, id)
      }
      for (const [paneId, n] of Object.entries(panes)) {
        if (!isCount(n) || numbers.paneByNumber.has(n)) continue
        numbers.paneNumber.set(paneId, n)
        numbers.paneByNumber.set(n, paneId)
        this.paneHome.set(paneId, id)
      }
      // As herdr's restore: past both the saved counter and every number in use.
      numbers.nextTab = Math.max(isCount(raw['nextTab']) ? raw['nextTab'] : 1, ...[...numbers.tabByNumber.keys()].map((n) => n + 1))
      numbers.nextPane = Math.max(isCount(raw['nextPane']) ? raw['nextPane'] : 1, ...[...numbers.paneByNumber.keys()].map((n) => n + 1))
    }
  }

  /** The live numbers, for the session file. */
  serialize(): PersistedPublicIds {
    this.sync()
    const state = this.state()
    const workspaces: Record<string, PersistedPublicIds['workspaces'][string]> = {}
    for (const workspace of state.orderedWorkspaces()) {
      const numbers = this.workspaces.get(workspace.id)
      if (numbers === undefined) continue
      const tabs: Record<string, number> = {}
      const panes: Record<string, number> = {}
      for (const tab of state.tabsOf(workspace.id)) {
        const tabNumber = numbers.tabNumber.get(tab.id)
        if (tabNumber !== undefined) tabs[tab.id] = tabNumber
        for (const paneId of paneIds(tab.layout)) {
          const paneNumber = numbers.paneNumber.get(paneId)
          if (paneNumber !== undefined) panes[paneId] = paneNumber
        }
      }
      workspaces[workspace.id] = { number: numbers.number, nextTab: numbers.nextTab, nextPane: numbers.nextPane, tabs, panes }
    }
    return { workspaces }
  }

  private numbersOf(workspaceId: string): WorkspaceNumbers | undefined {
    this.sync()
    let numbers = this.workspaces.get(workspaceId)
    if (numbers === undefined && workspaceId.length > 0) {
      this.sync(true)
      numbers = this.workspaces.get(workspaceId)
    }
    return numbers
  }

  workspace(workspaceId: string): string {
    const numbers = this.numbersOf(workspaceId)
    return numbers === undefined ? workspaceId : `w${encodePublicNumber(numbers.number)}`
  }

  tabNumber(workspaceId: string, tabId: string): number | undefined {
    const numbers = this.numbersOf(workspaceId)
    if (numbers !== undefined && !numbers.tabNumber.has(tabId) && !hasValue(numbers.tabByNumber, tabId)) this.sync(true)
    return numbers?.tabNumber.get(tabId) ?? lastKeyOf(numbers?.tabByNumber, tabId)
  }

  tab(workspaceId: string, tabId: string): string {
    const n = this.tabNumber(workspaceId, tabId)
    return `${this.workspace(workspaceId)}:${n === undefined ? tabId : `t${encodePublicNumber(n)}`}`
  }

  pane(workspaceId: string, paneId: string): string {
    const numbers = this.numbersOf(workspaceId)
    if (numbers !== undefined && !numbers.paneNumber.has(paneId) && !hasValue(numbers.paneByNumber, paneId)) this.sync(true)
    // A pane that left this workspace answers with the number it had here, which is
    // what an event about the move (`previous_pane_id`) needs.
    const n = numbers?.paneNumber.get(paneId) ?? lastKeyOf(numbers?.paneByNumber, paneId)
    return `${this.workspace(workspaceId)}:${n === undefined ? paneId : `p${encodePublicNumber(n)}`}`
  }

  /** Our workspace id for a public `w<n>`, if it was ever handed out. */
  workspaceForPublic(raw: string): string | undefined {
    this.sync()
    if (!raw.startsWith('w')) return undefined
    const n = decodePublicNumber(raw.slice(1))
    return n === null ? undefined : this.workspaceByNumber.get(n)
  }

  tabForNumber(workspaceId: string, n: number): string | undefined {
    return this.numbersOf(workspaceId)?.tabByNumber.get(n)
  }

  paneForNumber(workspaceId: string, n: number): string | undefined {
    return this.numbersOf(workspaceId)?.paneByNumber.get(n)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function hasValue(map: ReadonlyMap<number, string>, value: string): boolean {
  for (const candidate of map.values()) if (candidate === value) return true
  return false
}

function lastKeyOf(map: ReadonlyMap<number, string> | undefined, value: string): number | undefined {
  let found: number | undefined
  if (map !== undefined) for (const [key, candidate] of map) if (candidate === value) found = key
  return found
}

// ---------------------------------------------------------------------------
// The session the herdr socket serves
// ---------------------------------------------------------------------------

/**
 * One daemon serves one session, and herdr's counter is process-wide too; the herdr
 * front door binds its runtime's registry here (`server.ts`) so the shape builders
 * below need no extra argument. Before any bind, ids pass through unnumbered.
 */
let bound: PublicIds | null = null

export function bindPublicIds(ids: PublicIds): void {
  bound = ids
}

export function publicWorkspaceId(workspaceId: string): string {
  return bound === null ? workspaceId : bound.workspace(workspaceId)
}

export function publicTabId(workspaceId: string, tabId: string): string {
  return bound === null ? `${workspaceId}:${tabId}` : bound.tab(workspaceId, tabId)
}

export function publicPaneId(workspaceId: string, paneId: string): string {
  return bound === null ? `${workspaceId}:${paneId}` : bound.pane(workspaceId, paneId)
}

/** herdr's `TabInfo.number`: the tab's public number, not its position. */
export function publicTabNumber(workspaceId: string, tabId: string): number | undefined {
  return bound?.tabNumber(workspaceId, tabId)
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

/** herdr's `parse_workspace_id`, or undefined. */
function findWorkspace(state: SessionStateSnapshot, raw: string): string | undefined {
  const live = (id: string | undefined): string | undefined =>
    id !== undefined && state.workspaces.some((workspace) => workspace.workspaceId === id) ? id : undefined
  const byPublic = live(bound?.workspaceForPublic(raw))
  if (byPublic !== undefined) return byPublic
  const byOurs = live(raw)
  if (byOurs !== undefined) return byOurs
  const position = raw.startsWith('w_') ? raw.slice(2) : raw
  if (!/^\d+$/u.test(position)) return undefined
  return state.workspaceOrder[Number.parseInt(position, 10) - 1]
}

function findTab(state: SessionStateSnapshot, raw: string): string | undefined {
  const live = (id: string | undefined): string | undefined =>
    id !== undefined && state.tabs.some((tab) => tab.tabId === id) ? id : undefined
  const tabsOf = (workspaceId: string): readonly string[] =>
    state.workspaces.find((workspace) => workspace.workspaceId === workspaceId)?.tabIds ?? []
  const inWorkspace = (workspaceId: string, id: string | undefined): string | undefined =>
    id !== undefined && tabsOf(workspaceId).includes(id) ? id : undefined

  // herdr's legacy `t_<workspace>_<position>`.
  if (raw.startsWith('t_')) {
    const at = raw.lastIndexOf('_')
    const workspaceId = findWorkspace(state, raw.slice(2, at))
    const position = raw.slice(at + 1)
    if (workspaceId === undefined || at <= 1 || !/^\d+$/u.test(position)) return undefined
    return tabsOf(workspaceId)[Number.parseInt(position, 10) - 1]
  }
  const colon = raw.lastIndexOf(':')
  if (colon < 0) return live(raw)
  const workspaceRaw = raw.slice(0, colon)
  const local = raw.slice(colon + 1)
  const workspaceId = findWorkspace(state, workspaceRaw)
  if (workspaceId !== undefined) {
    if (local.startsWith('t')) {
      const n = decodePublicNumber(local.slice(1))
      const byNumber = n === null ? undefined : inWorkspace(workspaceId, bound?.tabForNumber(workspaceId, n))
      if (byNumber !== undefined) return byNumber
    } else if (/^\d+$/u.test(local)) {
      return tabsOf(workspaceId)[Number.parseInt(local, 10) - 1]
    }
  }
  // The long form older builds printed: `<our workspace id>:<our tab id>`.
  return live(local)
}

function findPane(state: SessionStateSnapshot, raw: string): string | undefined {
  const live = (id: string | undefined): string | undefined =>
    id !== undefined && state.panes.some((pane) => pane.paneId === id) ? id : undefined
  const colon = raw.lastIndexOf(':')
  if (colon >= 0) {
    const local = raw.slice(colon + 1)
    const workspaceId = findWorkspace(state, raw.slice(0, colon)) ?? bound?.workspaceForPublic(raw.slice(0, colon))
    if (workspaceId !== undefined && local.startsWith('p')) {
      // Also an alias: a pane that has since moved to another workspace still answers
      // to the id it had here, as long as it is open.
      const n = decodePublicNumber(local.slice(1))
      const byNumber = n === null ? undefined : live(bound?.paneForNumber(workspaceId, n))
      if (byNumber !== undefined) return byNumber
    }
    return live(local)
  }
  const byOurs = live(raw)
  if (byOurs !== undefined) return byOurs
  // herdr's `<workspace>-<number>`.
  const dash = raw.lastIndexOf('-')
  if (dash > 0 && /^\d+$/u.test(raw.slice(dash + 1))) {
    const workspaceId = findWorkspace(state, raw.slice(0, dash))
    if (workspaceId !== undefined) return live(bound?.paneForNumber(workspaceId, Number.parseInt(raw.slice(dash + 1), 10)))
  }
  return undefined
}

export function resolveWorkspaceId(state: SessionStateSnapshot, raw: string): string {
  const found = findWorkspace(state, raw)
  if (found !== undefined) return found
  throw new RequestError('workspace_not_found', `workspace ${raw} not found`)
}

export function resolveTabId(state: SessionStateSnapshot, raw: string): string {
  const found = findTab(state, raw)
  if (found !== undefined) return found
  throw new RequestError('tab_not_found', `tab ${raw} not found`)
}

export function resolvePaneId(state: SessionStateSnapshot, raw: string): string {
  const found = findPane(state, raw)
  if (found !== undefined) return found
  throw new RequestError('pane_not_found', `pane ${raw} not found`)
}
