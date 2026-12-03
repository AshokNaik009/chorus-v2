/**
 * The file explorer: a tree with git decorations.
 *
 * The shape is herdr-sidebar's Explorer (MIT); the implementation is this project's.
 * See `NOTICE`.
 *
 * ## Lazy, and flattened for drawing
 *
 * A node's children are `null` until it is expanded, because a checkout with a
 * `node_modules` is hundreds of thousands of entries and the ones on screen are the
 * few dozen someone opened. What is drawn is a flat list built from the expanded
 * nodes, so scrolling and cursor movement are index arithmetic rather than a walk.
 *
 * ## Glyphs are ASCII unless asked
 *
 * Nerd Font icons look better and cost correctness: they live in the Private Use Area,
 * `codePointWidth` measures them as one column, and a terminal or font that disagrees
 * shifts every column after them — which is the bug `pane-buttons = ascii` already
 * exists to escape. Phase 9 added the setting the previous note promised: `[sidebar]
 * icons` picks one of three themes, `ascii` is the default and draws no icon column at
 * all, and `icons.ts` holds the reason and the width check.
 *
 * ## Everything drawn is measured in columns, not characters
 *
 * Every string this file puts on screen goes through `truncate`, which counts display
 * columns. A `slice` counts UTF-16 code units, and the two disagree about every CJK
 * filename, every emoji and every combining mark — by a factor of two in the direction
 * that silently loses half a row.
 */

import { ATTR_BOLD, ATTR_DIM, ScreenBuffer, stringWidth, truncate, type Rect, type Style } from '@leap-chorus/tui'
import type { FsEntry, GitStatusResult } from '@leap-chorus/protocol'
import { wrapWords, type Palette } from './chrome.js'
import { ASCII_THEME, iconFor, iconKind, type IconKind, type IconTheme } from './icons.js'
import { ScrollView, needsScrollbar, renderScrollbar } from './scrollview.js'

export interface TreeNode {
  /** Repo-relative. `''` is the root, which is never drawn as a row. */
  readonly path: string
  readonly name: string
  readonly kind: 'dir' | 'file' | 'other'
  expanded: boolean
  /** Null until listed. Empty means listed and empty. */
  children: TreeNode[] | null
  loading: boolean
  /**
   * Git ignores it, or something above it. Mutable because a re-listing keeps the old
   * node (see `merge`) and a `.gitignore` edit can change the answer under it.
   */
  ignored: boolean
}

/** A drawable line: a node plus how deep it sits. */
export interface TreeRow {
  /** The node the row acts on — for a compacted row, the deepest of the chain. */
  readonly node: TreeNode
  readonly depth: number
  /**
   * Every node the row stands for, outermost first. One long unless compact folders
   * folded a single-child directory chain into this row, as VS Code draws `a/b/c`.
   */
  readonly chain: readonly TreeNode[]
}

/** One step of the activity fade: how long a tint stays at each strength. */
export const ACTIVITY_FADE_MS = [1_200, 2_600] as const

export type ExplorerOutcome =
  | { readonly kind: 'none' }
  | { readonly kind: 'close' }
  | { readonly kind: 'refresh' }
  /** Load this directory's children; the app calls `adopt` when they arrive. */
  | { readonly kind: 'expand'; readonly path: string }
  | { readonly kind: 'open'; readonly path: string }
  /**
   * Show this file in the dock's preview, and open nothing.
   *
   * Distinct from `open` because a click and `⏎` are not the same request. `⏎` is
   * "open this", and `[sidebar] preview` decides whether that means the dock or a
   * `$PAGER` pane. A *click* is a glance — a mouse user clicking down a tree to see
   * what is in each file must not be spawning a pane per file, which is exactly what
   * happens when a click is treated as `⏎` with the setting off.
   */
  | { readonly kind: 'preview'; readonly path: string }
  /**
   * Stage this path. A directory stages the files beneath it — the daemon enumerates
   * them rather than handing the directory to `git add`, which is what keeps a nested
   * repository from being recorded as a gitlink. See `git.ts`.
   */
  | { readonly kind: 'stage'; readonly path: string }
  /**
   * Open the row menu for this path.
   *
   * herdr-sidebar's `m`, and the `ContextMenu` widget it needs already existed in
   * `prompt.ts` — this row was an orphan in `PARITY.md` only because nothing had
   * connected the two. The panel holds no menu state: it names the row and the app
   * builds the menu, the same split every other action here follows.
   */
  | { readonly kind: 'menu'; readonly path: string; readonly isDir: boolean }

/**
 * Keep the old node wherever the new listing has the same path and kind.
 *
 * Keeping the *node* is the point: it carries `expanded` and the children below it, so
 * a subtree three levels deep survives its parent being re-listed. A path whose kind
 * changed — a file replaced by a directory — is taken fresh, because its children are
 * no longer about the same thing.
 */
function merge(previous: TreeNode[] | null, fresh: TreeNode[]): TreeNode[] {
  if (previous === null) return fresh
  const byPath = new Map(previous.map((node) => [node.path, node]))
  return fresh.map((node) => {
    const old = byPath.get(node.path)
    if (old === undefined || old.kind !== node.kind) return node
    old.ignored = node.ignored
    return old
  })
}

function makeNode(entry: FsEntry, parentPath: string, parentIgnored: boolean): TreeNode {
  return {
    path: parentPath === '' ? entry.name : `${parentPath}/${entry.name}`,
    name: entry.name,
    kind: entry.kind,
    expanded: false,
    children: null,
    loading: false,
    // Everything under an ignored directory is ignored, which git only reports for the
    // directory itself — so the flag is inherited here rather than asked for again.
    ignored: parentIgnored || entry.ignored === true
  }
}

export class ExplorerPanel {
  /** The root's children, or null before the first listing arrives. */
  private roots: TreeNode[] | null = null
  root = ''
  error: string | null = null
  status: GitStatusResult | null = null
  showHidden = false
  context = ''
  activityNote = ''
  readonly activity = new Map<string, 'read' | 'write'>()
  /** When each `activity` entry was noted, for the fade. Missing means "just now". */
  readonly activityAt = new Map<string, number>()
  /**
   * Fold a chain of single-child directories into one `a/b/c` row, as VS Code's
   * `explorer.compactFolders` does. On, like VS Code's default. The chain is built from
   * listings the tree already has; `FileBrowser` lists the next link when one opens.
   */
  compactFolders = true
  /** The ancestor row the sticky header stands for, while one is drawn. */
  private sticky: { readonly y: number; readonly index: number } | null = null
  /**
   * The glyph set, handed down by the container from `[sidebar] icons`.
   *
   * `ascii` — which draws no icon column at all — until told otherwise, so the tree is
   * byte-identical to what phases 7 and 8 shipped unless somebody asked for more. See
   * `icons.ts` for why that default is about column widths and not about taste.
   */
  icons: IconTheme = ASCII_THEME
  private cursor = 0
  private manualScroll = false
  private revealedPath: string | null = null
  private readonly view = new ScrollView()

  /**
   * Take a listing for `path`.
   *
   * Merged against what was there rather than replacing it, at every level including
   * the root, so a refresh keeps the open subtrees open. Folding the whole tree up on
   * every `r` — or on every git change, once this polls — would make the key useless.
   */
  adopt(root: string, path: string, entries: readonly FsEntry[]): void {
    if (root !== this.root) {
      if (path !== '') return
      this.roots = null
      this.cursor = 0
      this.view.offset = 0
      this.status = null
      this.activity.clear()
      this.activityAt.clear()
      this.activityNote = ''
      this.revealedPath = null
    }
    const selected = this.selected()?.path
    this.root = root
    this.error = null
    if (path === '') {
      this.roots = merge(this.roots, entries.map((entry) => makeNode(entry, path, false)))
    } else {
      const node = this.find(path)
      if (node === null) return
      const fresh = entries.map((entry) => makeNode(entry, path, node.ignored))
      const firstLoad = node.children === null && !node.loading
      node.children = merge(node.children, fresh)
      node.loading = false
      if (firstLoad) node.expanded = true
    }
    if (selected !== undefined) {
      let path = selected
      while (path !== '' && !this.select(path)) path = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    }
    this.clampCursor()
  }

  /**
   * Every open directory, parents before children.
   *
   * Walked over nodes rather than rows, because a compacted row stands for several
   * open directories and a refresh has to re-list each of them.
   */
  expandedPaths(): string[] {
    const out: string[] = []
    const walk = (nodes: TreeNode[] | null): void => {
      for (const node of this.visible(nodes ?? [])) {
        if (node.kind !== 'dir' || !node.expanded) continue
        out.push(node.path)
        walk(node.children)
      }
    }
    walk(this.roots)
    return out
  }

  /**
   * The next link of a compact chain, if `path` just opened onto exactly one folder.
   *
   * Marked loading and open here, the same as `activate` marks a folder before asking
   * for it, so the row reads `a/b ·` until the listing lands and then folds in. The
   * caller lists the returned path; `null` means the chain ends here.
   */
  compactNext(path: string): string | null {
    if (!this.compactFolders) return null
    const node = this.find(path)
    if (node === null || node.kind !== 'dir' || !node.expanded || node.children === null) return null
    const children = this.visible(node.children)
    const only = children[0]
    if (children.length !== 1 || only === undefined || only.kind !== 'dir') return null
    if (only.children !== null || only.loading) return null
    only.loading = true
    only.expanded = true
    return only.path
  }

  /** The row standing for `path`, compacted chains included. */
  private indexOf(path: string, rows: TreeRow[] = this.rows()): number {
    return rows.findIndex((row) => row.node.path === path || row.chain.some((node) => node.path === path))
  }

  select(path: string): boolean {
    const index = this.indexOf(path)
    if (index !== -1) this.cursor = index
    return index !== -1
  }

  reveal(path: string): void {
    this.revealedPath = path
    const parts = path.split('/')
    for (let i = 1; i < parts.length; i++) {
      const node = this.find(parts.slice(0, i).join('/'))
      if (node !== null) node.expanded = true
    }
    this.select(path)
    this.manualScroll = false
  }

  fail(message: string, path?: string): void {
    this.error = message
    const node = path === undefined ? this.selected() : this.find(path)
    if (node !== null) node.loading = false
  }

  private find(path: string, nodes: TreeNode[] | null = this.roots): TreeNode | null {
    for (const node of nodes ?? []) {
      if (node.path === path) return node
      const found = this.find(path, node.children)
      if (found !== null) return found
    }
    return null
  }

  private visible(nodes: TreeNode[]): TreeNode[] {
    return this.showHidden ? nodes : nodes.filter((node) => !node.name.startsWith('.') ||
      this.revealedPath === node.path || this.revealedPath?.startsWith(`${node.path}/`))
  }

  /** The flattened, currently-drawable rows. */
  rows(): TreeRow[] {
    const out: TreeRow[] = []
    const walk = (nodes: TreeNode[], depth: number): void => {
      for (const first of this.visible(nodes)) {
        let node = first
        const chain = [first]
        while (this.compactFolders && node.kind === 'dir' && node.expanded && node.children !== null) {
          const children = this.visible(node.children)
          const only = children[0]
          if (children.length !== 1 || only === undefined || only.kind !== 'dir') break
          node = only
          chain.push(node)
        }
        out.push({ node, depth, chain })
        if (node.expanded && node.children !== null) walk(node.children, depth + 1)
      }
    }
    if (this.roots !== null) walk(this.roots, 0)
    return out
  }

  selected(): TreeNode | null {
    return this.rows()[this.cursor]?.node ?? null
  }

  private clampCursor(): void {
    const count = this.rows().length
    if (count === 0) {
      this.cursor = 0
      return
    }
    this.cursor = Math.min(Math.max(this.cursor, 0), count - 1)
  }


  handleKey(name: string, char: string | undefined): ExplorerOutcome {
    this.manualScroll = false
    if (name === 'home') this.cursor = 0
    if (name === 'end') this.cursor = Math.max(0, this.rows().length - 1)
    if (name === 'pageup' || name === 'pagedown') {
      this.cursor += name === 'pageup' ? -10 : 10
      this.clampCursor()
    }
    if (name === 'escape') return { kind: 'close' }
    if (name === 'up' || char === 'k') {
      this.cursor -= 1
      this.clampCursor()
      return { kind: 'none' }
    }
    if (name === 'down' || char === 'j') {
      this.cursor += 1
      this.clampCursor()
      return { kind: 'none' }
    }
    if (name === 'enter' || char === 'l' || name === 'right') return this.activate()
    if (char === 'h' || name === 'left') return this.collapse()

    switch (char) {
      case 'q':
      case 'b':
        return { kind: 'close' }
      case 'r':
        return { kind: 'refresh' }
      case 's': {
        // The Explorer's one write. It is here rather than only in the panel because
        // the tree is where a *directory* is a thing you can point at.
        const node = this.selected()
        return node === null ? { kind: 'none' } : { kind: 'stage', path: node.path }
      }
      case 'm': {
        const node = this.selected()
        return node === null ? { kind: 'none' } : { kind: 'menu', path: node.path, isDir: node.kind === 'dir' }
      }
      case '.':
        this.revealedPath = null
        this.showHidden = !this.showHidden
        this.clampCursor()
        return { kind: 'none' }
      default:
        return { kind: 'none' }
    }
  }

  /** Enter on a directory expands or folds it; on a file it opens it. */
  activate(): ExplorerOutcome {
    const node = this.selected()
    if (node === null) return { kind: 'none' }
    if (node.kind !== 'dir') return { kind: 'open', path: node.path }
    if (node.expanded) {
      node.expanded = false
      this.clampCursor()
      return { kind: 'none' }
    }
    if (node.children !== null) {
      node.expanded = true
      this.clampCursor()
      return { kind: 'none' }
    }
    node.loading = true
    node.expanded = true
    return { kind: 'expand', path: node.path }
  }

  /**
   * Fold the selected directory, or jump to the parent of whatever is selected.
   *
   * Moving to the parent when there is nothing to fold is what makes `h` usable as
   * "out": pressing it repeatedly walks up the tree instead of doing nothing.
   */
  private collapse(): ExplorerOutcome {
    const node = this.selected()
    if (node === null) return { kind: 'none' }
    if (node.kind === 'dir' && node.expanded) {
      node.expanded = false
      return { kind: 'none' }
    }
    // The row's *outermost* node: for a compacted `a/b/c`, "out" is `a`'s parent.
    const rows = this.rows()
    const top = rows[this.cursor]?.chain[0] ?? node
    const parent = top.path.includes('/') ? top.path.slice(0, top.path.lastIndexOf('/')) : null
    if (parent === null) return { kind: 'none' }
    const index = this.indexOf(parent, rows)
    if (index !== -1) this.cursor = index
    return { kind: 'none' }
  }

  /**
   * Put the cursor on a clicked row, then fold a directory or glance at a file.
   *
   * A click used to only move the cursor, which made a folder look inert: you clicked
   * it, the row highlighted, and nothing opened. Every file tree a person has used —
   * herdr-sidebar included — folds a directory on a single click.
   *
   * A file is deliberately **not** treated as `⏎`. That was tried and was worse: with
   * `[sidebar] preview` off, `⏎` hands the file to `$PAGER` in a new pane, so clicking
   * down a tree to see what is in each file left a pane behind per click — and the
   * keyboard stays with the dock, so none of those panes could even be scrolled. A
   * click previews in the dock and opens nothing.
   */
  clickRow(screenRow: number, area: Rect): ExplorerOutcome {
    // The sticky header is the folder it names: a click goes there, as VS Code's does.
    if (this.sticky !== null && screenRow === this.sticky.y) {
      this.cursor = this.sticky.index
      this.manualScroll = false
      this.clampCursor()
      return { kind: 'none' }
    }
    const index = this.view.indexAt(screenRow, area.y + LIST_TOP, this.rows().length, area.height - LIST_TOP)
    if (index === null) return { kind: 'none' }
    this.cursor = index
    const node = this.selected()
    if (node === null) return { kind: 'none' }
    if (node.kind !== 'dir') return { kind: 'preview', path: node.path }
    return this.activate()
  }

  /** Scroll without moving the cursor. The next keystroke pulls the view back to it. */
  scrollBy(delta: number, area: Rect): void {
    this.manualScroll = true
    this.view.by(delta, this.rows().length, Math.max(0, area.height - LIST_TOP))
  }

  /**
   * The git letter for a path: the file's own, or `·` for a directory containing one.
   *
   * The directory marker is what makes a folded tree worth looking at — it says there
   * is something under here without making you open every folder to find it.
   */
  decoration(path: string, kind: TreeNode['kind']): string | null {
    const index = this.decorations()
    if (index === null) return null
    if (kind === 'dir') {
      const count = index.dirs.get(path) ?? 0
      return count === 0 ? null : count === 1 ? '·' : `${count}·`
    }
    return index.files.get(path) ?? null
  }

  /**
   * The status, turned inside out into two lookups, once per status rather than per row.
   *
   * This used to be three linear scans *per row, per frame*, one of them spreading both
   * sides of the status into a fresh array to do it. A tree of forty visible rows over a
   * status of two hundred changes did twenty-four thousand string comparisons and forty
   * array allocations every time the dock repainted — and the dock repaints on every
   * keystroke. Building the index once per status makes it two hash lookups per row.
   *
   * Cached against the status *object*, not a copy of it: `adopt` and the app both
   * replace `status` wholesale, so identity is exactly the right invalidation signal and
   * there is no second thing to remember to update.
   */
  private decorationCache: {
    readonly status: GitStatusResult
    readonly files: Map<string, string>
    readonly dirs: Map<string, number>
    readonly dirLetters: Map<string, string>
  } | null = null

  private decorations(): {
    files: Map<string, string>
    dirs: Map<string, number>
    dirLetters: Map<string, string>
  } | null {
    const status = this.status
    if (status === null) return null
    const cached = this.decorationCache
    if (cached !== null && cached.status === status) return cached
    const files = new Map<string, string>()
    const dirs = new Map<string, number>()
    // Staged first, then unstaged, so the unstaged letter wins where a path is on both
    // sides — which is what the old `unstaged ?? staged` ordering said.
    for (const side of [status.staged, status.unstaged]) {
      for (const entry of side) {
        const seen = files.has(entry.path)
        files.set(entry.path, entry.letter)
        if (seen) continue
        // Every ancestor directory of a touched path is itself touched. Walking up once
        // per change is what replaces the per-directory `startsWith` scan.
        let slash = entry.path.indexOf('/')
        while (slash !== -1) {
          const dir = entry.path.slice(0, slash)
          dirs.set(dir, (dirs.get(dir) ?? 0) + 1)
          slash = entry.path.indexOf('/', slash + 1)
        }
      }
    }
    // A folder takes the loudest colour beneath it, as VS Code's do: one conflict deep
    // in a folded tree is worth seeing from the top. A second pass, over final letters,
    // so a path on both sides counts once and by the letter it is drawn with.
    const dirLetters = new Map<string, string>()
    for (const [path, letter] of files) {
      let slash = path.indexOf('/')
      while (slash !== -1) {
        const dir = path.slice(0, slash)
        const held = dirLetters.get(dir)
        if (held === undefined || letterRank(letter) > letterRank(held)) dirLetters.set(dir, letter)
        slash = path.indexOf('/', slash + 1)
      }
    }
    this.decorationCache = { status, files, dirs, dirLetters }
    return this.decorationCache
  }

  /** The git letter a row's *name* is coloured by: its own, or its folder's loudest. */
  private nameLetter(path: string, kind: TreeNode['kind']): string | null {
    const index = this.decorations()
    if (index === null) return null
    return (kind === 'dir' ? index.dirLetters.get(path) : index.files.get(path)) ?? null
  }

  /**
   * How loud an activity tint still is: 0 fresh, 1 settling, 2 nearly gone.
   *
   * Three steps rather than a gradient, because the dock draws in the 256-colour cube
   * and a terminal's own palette cannot be interpolated. Fresh carries the card tint and
   * bold, the middle step keeps only the hue, the last dims it — fill and weight fade
   * while the hue, which is what says read or write, stays to the end.
   */
  activityLevel(path: string, now = Date.now()): 0 | 1 | 2 {
    const age = now - (this.activityAt.get(path) ?? now)
    return age < ACTIVITY_FADE_MS[0] ? 0 : age < ACTIVITY_FADE_MS[1] ? 1 : 2
  }

  private activityStyle(kind: 'read' | 'write', level: 0 | 1 | 2, base: Style, palette: Palette): Style {
    const fg = kind === 'write' ? palette.agent['working']?.fg ?? 3 : palette.focusBorder?.fg ?? 6
    if (level === 0) return { ...base, fg, bg: palette.card.bg, attrs: base.attrs | ATTR_BOLD }
    if (level === 1) return { ...base, fg }
    return { ...base, fg, attrs: base.attrs | ATTR_DIM }
  }

  /**
   * The row index of the folder the sticky header pins, for a list scrolled to `offset`.
   *
   * VS Code's sticky scroll, in one row: the header covers the first list line and names
   * the folder the row *beneath* it belongs to, once that folder's own row has scrolled
   * under. Nothing at the top of the list, and nothing over a top-level row, which has no
   * folder to name.
   */
  private stickyFor(rows: TreeRow[], offset: number, height: number): number | null {
    if (offset === 0 || height < 3) return null
    const beneath = rows[offset + 1]
    if (beneath === undefined || beneath.depth === 0) return null
    for (let index = offset; index >= 0; index--) {
      if ((rows[index]?.depth ?? 0) === beneath.depth - 1) return index
    }
    return null
  }

  renderInto(buffer: ScreenBuffer, area: Rect, palette: Palette): void {
    const right = area.x + area.width
    const height = area.height - LIST_TOP
    this.sticky = null
    buffer.writeString(
      area.x,
      area.y,
      truncate(this.root === '' ? 'explorer' : basename(this.root), area.width),
      palette.sidebarActive,
      right
    )

    if (area.height > 1) buffer.writeString(area.x, area.y + 1, truncate(this.activityNote || this.context, area.width), palette.agent['idle'] ?? palette.sidebar, right)

    if (this.error !== null) {
      // Wrapped, not clipped: a stage that stopped at a nested repository says so in a
      // sentence, and thirty-four columns of it is the half that names no reason.
      let y = area.y + LIST_TOP
      for (const line of wrapWords(this.error, area.width)) {
        if (y >= area.y + area.height) break
        buffer.writeString(area.x, y, line, palette.agent['blocked'] ?? palette.sidebar, right)
        y += 1
      }
      return
    }
    const rows = this.rows()
    if (this.roots === null) {
      buffer.writeString(area.x, area.y + LIST_TOP, truncate('loading…', area.width), palette.sidebar, right)
      return
    }
    if (rows.length === 0) {
      buffer.writeString(area.x, area.y + LIST_TOP, truncate('empty', area.width), palette.sidebar, right)
      return
    }

    const bar = needsScrollbar(rows.length, height)
    const room = area.width - (bar ? 1 : 0)
    let offset = this.manualScroll
      ? this.view.clamp(rows.length, height)
      : this.view.follow(this.cursor, rows.length, height)
    let sticky = this.stickyFor(rows, offset, height)
    // The header covers the first list line, so a cursor `follow` left there would be
    // selected and invisible. One row up uncovers it, which also gives a keyboard walk
    // upwards a row of context above the cursor.
    if (sticky !== null && !this.manualScroll && this.cursor === offset && offset > 0) {
      offset -= 1
      this.view.offset = offset
      sticky = this.stickyFor(rows, offset, height)
    }

    // A folded folder with activity beneath it carries the tint too, at its last step:
    // following a file into a closed tree should not lose it.
    const activeDirs = new Map<string, 'read' | 'write'>()
    for (const [path, kind] of this.activity) {
      let slash = path.indexOf('/')
      while (slash !== -1) {
        const dir = path.slice(0, slash)
        if (activeDirs.get(dir) !== 'write') activeDirs.set(dir, kind)
        slash = path.indexOf('/', slash + 1)
      }
    }
    const now = Date.now()
    const cursorRow = rows[this.cursor]
    // The guide under the selection's own folder is drawn at full weight and the rest
    // dim — VS Code's active indent guide, which says which column you are in.
    const activeGuide = cursorRow === undefined ? -1 : cursorRow.depth - 1

    let y = area.y + LIST_TOP
    for (let index = offset; index < Math.min(rows.length, offset + height); index++) {
      const row = rows[index] as TreeRow
      const node = row.node
      const isSelected = index === this.cursor
      const activity = node.kind === 'dir'
        ? node.expanded ? undefined : activeDirs.get(node.path)
        : this.activity.get(node.path)
      const level = activity === undefined ? 0 : node.kind === 'dir' ? 2 : this.activityLevel(node.path, now)
      const letter = this.decoration(node.path, node.kind)
      const tone = this.nameLetter(node.path, node.kind)

      const base = palette.sidebar
      const rowStyle = isSelected
        ? palette.sidebarActive
        : activity !== undefined && level === 0 ? this.activityStyle(activity, 0, base, palette) : base
      buffer.fill({ x: area.x, y, width: room, height: 1 }, ' ', rowStyle)

      // The name: activity outranks git, because it is the newer news and it fades; git
      // outranks ignored. Selection keeps its own style whole, so the cursor row reads
      // as one bar.
      let nameStyle: Style = rowStyle
      if (!isSelected) {
        if (activity !== undefined) nameStyle = this.activityStyle(activity, level, base, palette)
        else if (tone !== null) nameStyle = letterStyle(tone, palette, base)
        else if (node.ignored) nameStyle = { ...base, attrs: base.attrs | ATTR_DIM }
      }
      const dim = (style: Style): Style => isSelected ? style : { ...style, attrs: style.attrs | ATTR_DIM }

      // The letter is pinned to the right edge, so the eye reads one column of them.
      const space = Math.max(0, room - (letter === null ? 0 : stringWidth(letter) + 1))
      const limit = area.x + space
      let x = area.x
      // Segments, each in its own style, measured in columns. A segment that does not
      // fit is cut with `…` and ends the row — what `truncate` did to the old single
      // string, so a narrow dock still reads the same.
      const put = (text: string, style: Style): boolean => {
        if (text.length === 0) return true
        if (x + stringWidth(text) <= limit) {
          x = buffer.writeString(x, y, text, style, limit)
          return true
        }
        x = buffer.writeString(x, y, truncate(text, limit - x), style, limit)
        return false
      }

      let fits = true
      // Indent guides: one `│` per level, under the marker of the folder that owns it.
      for (let depth = 0; depth < row.depth && fits; depth++) {
        fits = put('│ ', depth === activeGuide && !isSelected ? rowStyle : dim(rowStyle))
      }
      // `>` folded, `v` open, two spaces for a file: the marker column is always there
      // so names line up whatever a row happens to be.
      const marker = node.kind !== 'dir'
        ? activity === undefined ? '  ' : activity === 'read' ? 'R ' : 'W '
        : node.loading ? '· ' : node.expanded ? 'v ' : '> '
      if (fits) fits = put(marker, node.kind === 'dir' ? dim(rowStyle) : nameStyle)
      const icon = iconFor(this.icons, node.name, node.kind, node.expanded)
      if (fits) fits = put(icon, isSelected ? rowStyle : iconStyle(iconKind(node.name, node.kind, node.expanded), rowStyle))
      const label = row.chain.map((link) => link.name).join('/')
      if (fits) put(node.kind === 'dir' ? `${label}/` : label, nameStyle)

      if (letter !== null) {
        buffer.writeString(
          area.x + Math.max(0, room - stringWidth(letter)),
          y,
          letter,
          isSelected ? rowStyle : letterStyle(letter, palette, rowStyle),
          right
        )
      }
      y += 1
    }

    if (sticky !== null) {
      const folder = rows[sticky] as TreeRow
      const headerY = area.y + LIST_TOP
      // On the card surface, bold: phase 12's rules that a section is a tint and that
      // hierarchy is weight. The *tail* of a long path is kept, because the folder you
      // are in is the end of it.
      const header: Style = { ...palette.card, attrs: palette.card.attrs | ATTR_BOLD }
      buffer.fill({ x: area.x, y: headerY, width: room, height: 1 }, ' ', header)
      buffer.writeString(area.x, headerY, `v ${truncateStart(`${folder.node.path}/`, Math.max(0, room - 2))}`, header, area.x + room)
      this.sticky = { y: headerY, index: sticky }
    }

    if (bar) {
      renderScrollbar(
        buffer,
        { x: area.x + area.width - 1, y: area.y + LIST_TOP, width: 1, height },
        offset,
        rows.length,
        palette
      )
    }
  }
}

/** Rows above the list: the root name and a blank. */
const LIST_TOP = 2

function basename(path: string): string {
  const parts = path.split('/').filter((part) => part.length > 0)
  return parts[parts.length - 1] ?? path
}

/**
 * The colour a git letter means, on `base`'s background.
 *
 * Status is state, and phase 12 gives state its colour: red for what needs you
 * (deleted, conflicted), green for what is new (added, untracked), yellow for what
 * changed. These are the agent-state colours on purpose — the same three meanings, so a
 * theme that moves one moves both.
 */
function letterStyle(letter: string, palette: Palette, base: Style = palette.sidebar): Style {
  const fg = letter === '!' || letter === 'D'
    ? palette.agent['blocked']?.fg
    : letter === 'U' || letter === 'A'
      ? palette.agent['done']?.fg
      : palette.agent['working']?.fg
  return fg === undefined ? base : { ...base, fg }
}

/** Which letter a folder takes when its children disagree: the one that needs you most. */
function letterRank(letter: string): number {
  switch (letter) {
    case '!': return 5
    case 'M':
    case 'R':
    case 'C': return 4
    case 'D': return 3
    case 'A': return 2
    case 'U': return 1
    default: return 0
  }
}

/**
 * A hue per icon kind, from the 256-colour cube.
 *
 * Kind is identity, and phase 12's rule is that hue is identity — so the glyph carries
 * it and the name stays free for state. Only the glyph: the `ascii` theme draws none
 * and its rows are unchanged. Folders and plain files keep the row's own colour.
 */
const ICON_HUES: Partial<Record<IconKind, number>> = {
  code: 39,
  markup: 43,
  config: 180,
  image: 205,
  media: 135,
  archive: 208,
  binary: 245,
  lock: 245
}

function iconStyle(kind: IconKind, base: Style): Style {
  const fg = ICON_HUES[kind]
  return fg === undefined ? base : { ...base, fg }
}

/** Keep the end of `text`, which for a path is the part that says where you are. */
function truncateStart(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return ''
  if (stringWidth(text) <= maxWidth) return text
  if (maxWidth === 1) return '…'
  const chars = [...text]
  let out = ''
  let width = 0
  for (let i = chars.length - 1; i >= 0; i--) {
    const char = chars[i] as string
    const charWidth = stringWidth(char)
    if (width + charWidth > maxWidth - 1) break
    out = `${char}${out}`
    width += charWidth
  }
  return `…${out}`
}

export const EXPLORER_HINT =
  '↑↓ move · ⏎ open · h/l fold · s stage · m menu · . hidden · r refresh · ^p quick open · 2 search · 3 git · esc close'
