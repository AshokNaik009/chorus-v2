/**
 * herdr's worktree dialogs: new (`keys.new_worktree`), open (`keys.open_worktree`) and
 * remove (`keys.remove_worktree`).
 *
 * Ported from herdr's `src/client/shell/worktree_overlays.rs` (layout and strings),
 * `src/client/shell/worktrees.rs` (keys, the path preview, submit and result handling),
 * `src/client/shell/state.rs` (`status_label`, `matches_query`) and `src/worktree.rs`
 * (`generated_branch_slug`, `branch_to_path_slug`), Apache-2.0; see NOTICE.
 *
 * The dialogs speak herdr's own worktree API (`worktree.list|create|open|remove`), so
 * a checkout made here is the linked worktree workspace herdr's CLI would make.
 */

import { ATTR_BOLD } from '@leap-chorus/protocol'
import { truncate, type Rect, type ScreenBuffer, type Style } from '@leap-chorus/tui'
import type { Palette } from './chrome.js'
import { centeredPopup, drawButton, drawPanel } from './overlay.js'

/** herdr's `generated_branch_slug`. */
export function generatedBranchSlug(seed: number): string {
  const adjectives = ['brave', 'calm', 'clear', 'green', 'lucky', 'quiet', 'rapid', 'silver']
  const nouns = ['river', 'cloud', 'field', 'forest', 'harbor', 'meadow', 'stone', 'valley']
  const adjective = adjectives[seed % adjectives.length]
  const noun = nouns[Math.floor(seed / adjectives.length) % nouns.length]
  return `worktree/${adjective}-${noun}-${(seed & 0xffff).toString(16).padStart(4, '0')}`
}

/** herdr's `branch_to_path_slug`. */
export function branchToPathSlug(branch: string): string {
  let slug = ''
  let lastDash = false
  for (const ch of branch) {
    if (/[A-Za-z0-9]/u.test(ch)) {
      slug += ch.toLowerCase()
      lastDash = false
    } else if (!lastDash) {
      slug += '-'
      lastDash = true
    }
  }
  const trimmed = slug.replace(/^-+|-+$/gu, '')
  return trimmed.length === 0 ? 'worktree' : trimmed
}

/** herdr's `checkout_path_preview`. */
export function checkoutPathPreview(root: string, repo: string, branch: string): string {
  const separator = !root.startsWith('/') && root.includes('\\') ? '\\' : '/'
  let base = root
  while (base.endsWith(separator)) base = base.slice(0, -1)
  return `${base}${separator}${repo}${separator}${branchToPathSlug(branch)}`
}

/** One entry of herdr's `worktree.list`, as the open dialog shows it. */
export interface WorktreeEntry {
  readonly path: string
  readonly branch: string | null
  readonly isLinked: boolean
  readonly isDetached: boolean
  readonly openWorkspaceId: string | null
  readonly label: string
}

function statusLabel(entry: WorktreeEntry): string {
  if (entry.openWorkspaceId !== null) return 'open'
  if (entry.branch !== null) return ''
  return entry.isDetached && entry.isLinked ? 'detached' : 'root'
}

function matchesQuery(entry: WorktreeEntry, query: string): boolean {
  const q = query.trim().toLowerCase()
  return q.length === 0 || `${entry.label} ${entry.branch ?? ''} ${entry.path} ${statusLabel(entry)}`.toLowerCase().includes(q)
}

/** What a key did: nothing for the app, close, or send this request. */
export type WorktreeOutcome =
  | { readonly kind: 'none' }
  | { readonly kind: 'close' }
  | { readonly kind: 'create'; readonly workspaceId: string; readonly branch: string }
  | { readonly kind: 'open'; readonly workspaceId: string; readonly path: string }
  | { readonly kind: 'remove'; readonly workspaceId: string; readonly force: boolean }

const NONE: WorktreeOutcome = { kind: 'none' }

interface Buttons {
  primary: Rect | null
  cancel: Rect | null
  rows: Array<{ rect: Rect; index: number }>
  area: Rect | null
}

/** herdr's `row`: buttons of these widths, centred on the inside, `off` rows down. */
function buttonRow(inner: Rect, widths: readonly number[], gap: number, off: number): Rect[] {
  const total = widths.reduce((sum, w) => sum + w, 0) + gap * Math.max(0, widths.length - 1)
  let x = inner.x + Math.floor(Math.max(0, inner.width - total) / 2)
  const y = inner.y + Math.min(off, Math.max(0, inner.height - 1))
  return widths.map((w) => {
    const rect = { x, y, width: Math.min(w, Math.max(0, inner.width - (x - inner.x))), height: 1 }
    x += w + gap
    return rect
  })
}

function put(buffer: ScreenBuffer, x: number, y: number, width: number, text: string, style: Style): void {
  buffer.writeString(x, y, truncate(text, Math.max(0, width)), style, x + width)
}

function putRight(buffer: ScreenBuffer, rect: Rect, y: number, text: string, style: Style): void {
  const shown = truncate(text, rect.width)
  buffer.writeString(rect.x + rect.width - shown.length, y, shown, style, rect.x + rect.width)
}

/** A one-line text field: insert at the end, backspace, Ctrl+U clears. */
function editLine(value: string, name: string, char: string | undefined, ctrl: boolean): string | null {
  if (name === 'backspace') return value.slice(0, -1)
  if (ctrl && char === 'u') return ''
  if (ctrl || char === undefined || char.length === 0 || name === 'enter' || name === 'escape' || name === 'tab') return null
  return value + char
}

abstract class WorktreeDialog {
  error: string | null = null
  busy = false
  protected hits: Buttons = { primary: null, cancel: null, rows: [], area: null }
  abstract handleKey(name: string, char: string | undefined, ctrl: boolean): WorktreeOutcome
  abstract render(buffer: ScreenBuffer, cols: number, rows: number, palette: Palette): { x: number; y: number } | null
  protected abstract submit(): WorktreeOutcome

  /** herdr: the primary button submits, cancel (or a click outside) closes. */
  handleClick(column: number, row: number): WorktreeOutcome {
    const inside = (rect: Rect | null): boolean => rect !== null && column >= rect.x && column < rect.x + rect.width && row >= rect.y && row < rect.y + rect.height
    if (inside(this.hits.primary)) return this.submit()
    if (inside(this.hits.cancel)) return this.busy ? NONE : { kind: 'close' }
    if (!inside(this.hits.area)) return this.busy ? NONE : { kind: 'close' }
    return this.clickRow(column, row)
  }

  protected clickRow(_column: number, _row: number): WorktreeOutcome {
    return NONE
  }

  /** The request failed: show herdr's inline error and take keys again. */
  failed(message: string): void {
    this.busy = false
    this.error = message
  }
}

export class WorktreeCreateDialog extends WorktreeDialog {
  branch: string
  checkoutPath: string

  constructor(
    readonly workspaceId: string,
    readonly repoName: string,
    private readonly directory: string,
    seed: number = Date.now() * 1000
  ) {
    super()
    this.branch = generatedBranchSlug(Math.floor(seed) % 2 ** 31)
    this.checkoutPath = checkoutPathPreview(directory, repoName, this.branch)
  }

  handleKey(name: string, char: string | undefined, ctrl: boolean): WorktreeOutcome {
    if (!this.busy) {
      const next = editLine(this.branch, name, char, ctrl)
      if (next !== null) {
        this.branch = next
        this.checkoutPath = checkoutPathPreview(this.directory, this.repoName, this.branch)
        this.error = null
        return NONE
      }
      if (name === 'escape') return { kind: 'close' }
    }
    if (name === 'enter') return this.submit()
    return NONE
  }

  protected submit(): WorktreeOutcome {
    if (this.busy) return NONE
    const branch = this.branch.trim()
    if (branch.length === 0) {
      this.error = 'branch is required'
      return NONE
    }
    this.branch = branch
    this.checkoutPath = checkoutPathPreview(this.directory, this.repoName, branch)
    this.busy = true
    this.error = null
    return { kind: 'create', workspaceId: this.workspaceId, branch }
  }

  render(buffer: ScreenBuffer, cols: number, rows: number, palette: Palette): { x: number; y: number } | null {
    const popup = centeredPopup(cols, rows, 68, 12)
    if (popup === null) return null
    const inner = drawPanel(buffer, popup, palette)
    if (inner === null) return null
    const panel = palette.sidebar
    put(buffer, inner.x, inner.y, inner.width, 'new worktree', { ...panel, fg: palette.paneTitle.fg, attrs: ATTR_BOLD })
    put(buffer, inner.x, inner.y + 2, inner.width, ' branch', { ...panel, fg: palette.idleBorder.fg })
    const input = { ...palette.surface1, fg: palette.paneTitle.fg }
    buffer.fill({ x: inner.x, y: inner.y + 3, width: inner.width, height: 1 }, ' ', input)
    const fieldWidth = Math.max(0, inner.width - 2)
    const shown = this.branch.length > fieldWidth ? this.branch.slice(this.branch.length - fieldWidth) : this.branch
    put(buffer, inner.x + 1, inner.y + 3, fieldWidth, shown, input)
    put(buffer, inner.x, inner.y + 5, inner.width, ' checkout', { ...panel, fg: palette.idleBorder.fg })
    put(buffer, inner.x, inner.y + 6, inner.width, ` ${this.checkoutPath}`, { ...panel, fg: palette.tabIdle.fg })
    if (this.busy) put(buffer, inner.x, inner.y + 8, inner.width, ' creating…', { ...panel, fg: palette.focusBorder.fg })
    else if (this.error !== null) put(buffer, inner.x, inner.y + 8, inner.width, ` ${this.error}`, { ...panel, fg: red(palette) })
    const [primary, cancel] = buttonRow(inner, [20, 12], 2, 9)
    drawButton(buffer, primary as Rect, ' ↵ create and open ', palette)
    drawButton(buffer, cancel as Rect, ' esc cancel ', palette, { ...palette.surface1, fg: palette.paneTitle.fg })
    this.hits = { primary: primary ?? null, cancel: cancel ?? null, rows: [], area: popup }
    return this.busy ? null : { x: inner.x + 1 + shown.length, y: inner.y + 3 }
  }
}

export class WorktreeOpenDialog extends WorktreeDialog {
  selected = 0
  query = ''
  searchFocused = false

  constructor(
    readonly workspaceId: string,
    readonly entries: readonly WorktreeEntry[]
  ) {
    super()
  }

  filtered(): number[] {
    return this.entries.flatMap((entry, index) => (matchesQuery(entry, this.query) ? [index] : []))
  }

  private selectedIndex(): number | null {
    const filtered = this.filtered()
    return filtered.includes(this.selected) ? this.selected : (filtered[0] ?? null)
  }

  private move(delta: number): void {
    const filtered = this.filtered()
    if (filtered.length === 0) {
      this.selected = 0
      return
    }
    const at = Math.max(0, filtered.indexOf(this.selected))
    this.selected = filtered[Math.max(0, Math.min(filtered.length - 1, at + delta))] as number
  }

  handleKey(name: string, char: string | undefined, ctrl: boolean): WorktreeOutcome {
    if (!this.busy && this.searchFocused) {
      const next = editLine(this.query, name, char, ctrl)
      if (next !== null) {
        this.query = next
        this.selected = this.filtered()[0] ?? 0
        return NONE
      }
    }
    if (this.busy) return name === 'enter' ? this.submit() : NONE
    if (name === 'escape') return { kind: 'close' }
    if (name === 'enter') return this.submit()
    if (name === 'up' || (ctrl && char === 'p')) this.move(-1)
    else if (name === 'down' || (ctrl && char === 'n')) this.move(1)
    else if (!ctrl && char === '/' && !this.searchFocused) this.searchFocused = true
    return NONE
  }

  protected submit(): WorktreeOutcome {
    if (this.busy) return NONE
    const index = this.selectedIndex()
    const entry = index === null ? undefined : this.entries[index]
    if (index === null || entry === undefined) return NONE
    this.selected = index
    this.busy = true
    this.error = null
    return { kind: 'open', workspaceId: this.workspaceId, path: entry.path }
  }

  protected override clickRow(column: number, row: number): WorktreeOutcome {
    const hit = this.hits.rows.find(({ rect }) => column >= rect.x && column < rect.x + rect.width && row >= rect.y && row < rect.y + rect.height)
    if (hit !== undefined && !this.busy) this.selected = hit.index
    return NONE
  }

  render(buffer: ScreenBuffer, cols: number, rows: number, palette: Palette): { x: number; y: number } | null {
    const height = Math.max(12, Math.min(26, this.entries.length * 2 + 7))
    const popup = centeredPopup(cols, rows, 96, height)
    if (popup === null) return null
    const inner = drawPanel(buffer, popup, palette)
    if (inner === null) return null
    const panel = palette.sidebar
    put(buffer, inner.x, inner.y, inner.width, 'open worktree', { ...panel, fg: palette.paneTitle.fg, attrs: ATTR_BOLD })
    const search: Rect = { x: inner.x, y: inner.y + 1, width: inner.width, height: 1 }
    const filtered = this.filtered()
    const label = this.searchFocused ? ` / ${this.query}` : this.query.length > 0 ? ` / ${this.query}` : ' / filter worktrees'
    put(buffer, search.x, search.y, search.width, label, { ...panel, fg: this.searchFocused ? palette.paneTitle.fg : palette.idleBorder.fg })
    const count = filtered.length === this.entries.length ? `${this.entries.length} checkouts` : `${filtered.length}/${this.entries.length} checkouts`
    putRight(buffer, search, search.y, count, { ...panel, fg: palette.idleBorder.fg })
    put(buffer, inner.x, inner.y + 2, inner.width, '─'.repeat(inner.width), { ...panel, fg: palette.surface1.bg })
    const body: Rect = { x: inner.x, y: inner.y + 3, width: inner.width, height: Math.max(0, inner.height - 6) }
    const visible = Math.max(1, Math.floor(body.height / 2))
    const position = Math.max(0, filtered.indexOf(this.selected))
    const start = Math.min(Math.max(0, position - (visible - 1)), Math.max(0, filtered.length - visible))
    const rowHits: Array<{ rect: Rect; index: number }> = []
    filtered.slice(start, start + visible).forEach((index, n) => {
      const entry = this.entries[index] as WorktreeEntry
      const rect: Rect = { x: body.x, y: body.y + n * 2, width: body.width, height: 2 }
      rowHits.push({ rect, index })
      const selected = index === this.selected
      const style: Style = selected ? palette.accent : { ...panel, fg: palette.paneTitle.fg }
      buffer.fill(rect, ' ', style)
      put(buffer, rect.x, rect.y, rect.width, ` ${entry.label}`, { ...style, attrs: style.attrs | ATTR_BOLD })
      const status = statusLabel(entry)
      if (status.length > 0) putRight(buffer, rect, rect.y, status, style)
      put(buffer, rect.x, rect.y + 1, rect.width, ` ${entry.path}`, selected ? style : { ...panel, fg: palette.idleBorder.fg })
    })
    if (filtered.length === 0) put(buffer, body.x, body.y, body.width, ' no matching worktrees', { ...panel, fg: palette.idleBorder.fg })
    const statusY = inner.y + inner.height - 3
    if (this.busy) put(buffer, inner.x, statusY, inner.width, ' opening…', { ...panel, fg: palette.focusBorder.fg })
    else if (this.error !== null) put(buffer, inner.x, statusY, inner.width, ` ${this.error}`, { ...panel, fg: red(palette) })
    const [primary, cancel] = buttonRow(inner, [10, 12], 2, Math.max(0, inner.height - 1))
    drawButton(buffer, primary as Rect, ' ↵ open ', palette)
    drawButton(buffer, cancel as Rect, ' esc cancel ', palette, { ...palette.surface1, fg: palette.paneTitle.fg })
    this.hits = { primary: primary ?? null, cancel: cancel ?? null, rows: rowHits, area: popup }
    return this.searchFocused && !this.busy ? { x: search.x + 3 + this.query.length, y: search.y } : null
  }
}

export class WorktreeRemoveDialog extends WorktreeDialog {
  force = false

  constructor(
    readonly workspaceId: string,
    readonly path: string
  ) {
    super()
  }

  handleKey(name: string): WorktreeOutcome {
    if (name === 'escape' && !this.busy) return { kind: 'close' }
    if (name === 'enter') return this.submit()
    return NONE
  }

  protected submit(): WorktreeOutcome {
    if (this.busy) return NONE
    this.busy = true
    this.error = null
    return { kind: 'remove', workspaceId: this.workspaceId, force: this.force }
  }

  /** herdr: a dirty checkout turns the dialog into its force confirmation. */
  needsForce(): void {
    this.busy = false
    this.force = true
    this.error = null
  }

  render(buffer: ScreenBuffer, cols: number, rows: number, palette: Palette): null {
    const popup = centeredPopup(cols, rows, 72, 10)
    if (popup === null) return null
    const redStyle: Style = { ...palette.sidebar, fg: red(palette) }
    const inner = drawPanel(buffer, popup, palette, redStyle)
    if (inner === null) return null
    const panel = palette.sidebar
    const text: Style = { ...panel, fg: palette.paneTitle.fg }
    put(buffer, inner.x, inner.y, inner.width, ' delete worktree checkout?', { ...redStyle, attrs: ATTR_BOLD })
    put(buffer, inner.x, inner.y + 1, inner.width, ' This removes the checkout folder:', text)
    put(buffer, inner.x, inner.y + 2, inner.width, ` ${this.path}`, { ...panel, fg: palette.tabIdle.fg })
    put(buffer, inner.x, inner.y + 3, inner.width, ' The branch is not deleted. The Herdr workspace will close.', text)
    if (this.force) put(buffer, inner.x, inner.y + 4, inner.width, ' Dirty or untracked files will be permanently deleted.', redStyle)
    if (this.busy) put(buffer, inner.x, inner.y + 5, inner.width, ' removing…', { ...panel, fg: palette.focusBorder.fg })
    else if (this.error !== null) put(buffer, inner.x, inner.y + 5, inner.width, ` ${this.error}`, redStyle)
    const [primary, cancel] = buttonRow(inner, [18, 12], 2, 7)
    drawButton(buffer, primary as Rect, this.force ? ' ↵ delete anyway ' : ' ↵ remove ', palette, { fg: palette.sidebar.bg, bg: red(palette), attrs: 0 })
    drawButton(buffer, cancel as Rect, ' esc cancel ', palette, { ...palette.surface1, fg: palette.paneTitle.fg })
    this.hits = { primary: primary ?? null, cancel: cancel ?? null, rows: [], area: popup }
    return null
  }
}

function red(palette: Palette): number {
  return (palette.agent['blocked'] ?? palette.focusBorder).fg
}

export type AnyWorktreeDialog = WorktreeCreateDialog | WorktreeOpenDialog | WorktreeRemoveDialog
