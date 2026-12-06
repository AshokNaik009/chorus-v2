/**
 * herdr's copy mode (`keys.copy_mode`, `prefix+[`): a cursor over a pane's whole
 * history, vim motions, search, a selection, and a copy.
 *
 * Ported from herdr's `src/client/shell/copy_mode.rs` and `src/copy_mode.rs`
 * (Apache-2.0; see NOTICE). Rows are absolute (0 is the oldest scrollback row), as
 * herdr's are; the daemon owns the text, so word motions, search and the copied text
 * are its `pane.copy_motion`, `pane.copy_search` and `pane.selection.read`, and
 * scrolling is `pane.scroll`. Every key waits for its round trip before the next is
 * read, which is herdr's queueing of keys behind an in-flight request.
 *
 * Divergence: columns are string offsets into the row's text (cells for everything but
 * wide characters), because that is what the daemon's text methods count in.
 */

import type { PaneCopyMotionResult, PaneCopySearchResult, PaneSelectionReadResult, WireCopyMotion, WireTextPoint, WireTextRange } from '@leap-chorus/protocol'
import { ATTR_BOLD } from '@leap-chorus/protocol'
import type { ScreenBuffer, Rect, Style } from '@leap-chorus/tui'
import type { Palette } from './chrome.js'

export interface CopyMetrics {
  /** Rows of history above the screen (the snapshot's `scrollbackLines`). */
  readonly scrollback: number
  /** How far the view is scrolled back (`PaneRecord.scrollOffset`). */
  readonly offset: number
  readonly rows: number
  readonly cols: number
  /** The pane's own cursor on screen, if visible. */
  readonly cursor: { readonly x: number; readonly y: number; readonly visible: boolean } | null
}

export interface CopyHost {
  call<T>(method: string, params: Record<string, unknown>): Promise<T | null>
  metrics(): CopyMetrics | null
  copy(text: string): Promise<void>
}

export type CopyOutcome = 'stay' | 'exit'

export class CopyMode {
  cursor: WireTextPoint
  anchor: WireTextPoint | null = null
  linewise = false
  query = ''
  private direction: 'forward' | 'backward' = 'forward'
  matches: readonly WireTextRange[] = []
  current = -1
  total = 0
  currentGlobal = 0
  /** The search prompt, open: `/` forward or `?` backward, and the text typed so far. */
  prompt: { readonly direction: 'forward' | 'backward'; text: string } | null = null
  readonly entryOffset: number

  constructor(readonly paneId: string, private readonly host: CopyHost, metrics: CopyMetrics) {
    this.entryOffset = metrics.offset
    const top = metrics.scrollback - metrics.offset
    // herdr: start at the pane's own cursor when it is on screen, else column 0 of the bottom row.
    this.cursor =
      metrics.cursor !== null && metrics.cursor.visible && metrics.cursor.y < metrics.rows
        ? { row: top + metrics.cursor.y, col: Math.min(metrics.cursor.x, metrics.cols - 1) }
        : { row: top + metrics.rows - 1, col: 0 }
  }

  get selecting(): boolean {
    return this.anchor !== null
  }

  /** The current match, if any. */
  currentMatch(): WireTextRange | null {
    return this.matches[this.current] ?? null
  }

  async handleKey(name: string, char: string | undefined, ctrl: boolean, alt: boolean): Promise<CopyOutcome> {
    if (this.prompt !== null) return this.promptKey(name, char, ctrl)
    const metrics = this.host.metrics()
    if (metrics === null) return 'exit'
    if (alt) return 'stay'
    if (ctrl) {
      // herdr: only the four page keys take Ctrl.
      const page = Math.max(1, metrics.rows - 2)
      const half = Math.max(1, Math.floor(metrics.rows / 2))
      if (char === 'b') await this.page(-page, metrics)
      else if (char === 'f') await this.page(page, metrics)
      else if (char === 'u') await this.page(-half, metrics)
      else if (char === 'd') await this.page(half, metrics)
      return 'stay'
    }
    if (name === 'escape') {
      if (this.anchor !== null || this.query.length > 0 || this.matches.length > 0) {
        this.anchor = null
        this.linewise = false
        this.query = ''
        this.matches = []
        this.current = -1
        this.total = 0
        return 'stay'
      }
      return this.exit(false)
    }
    if (name === 'enter') return this.exit(true)
    if (name === 'pageup') {
      await this.page(-Math.max(1, metrics.rows - 2), metrics)
      return 'stay'
    }
    if (name === 'pagedown') {
      await this.page(Math.max(1, metrics.rows - 2), metrics)
      return 'stay'
    }
    if (name === 'home') return this.moveTo({ row: this.cursor.row, col: 0 }, metrics)
    if (name === 'end') return this.motion('line_end', metrics)
    const key = name === 'char' ? char : name === 'left' ? 'h' : name === 'right' ? 'l' : name === 'up' ? 'k' : name === 'down' ? 'j' : undefined
    const maxRow = metrics.scrollback + metrics.rows - 1
    switch (key) {
      case 'q':
        return this.exit(false)
      case 'y':
        return this.exit(true)
      case 'h':
        return this.moveTo({ row: this.cursor.row, col: Math.max(0, this.cursor.col - 1) }, metrics)
      case 'l':
        return this.moveTo({ row: this.cursor.row, col: Math.min(metrics.cols - 1, this.cursor.col + 1) }, metrics)
      case 'k':
        return this.moveTo({ row: Math.max(0, this.cursor.row - 1), col: this.cursor.col }, metrics)
      case 'j':
        return this.moveTo({ row: Math.min(maxRow, this.cursor.row + 1), col: this.cursor.col }, metrics)
      case 'g':
        this.cursor = { row: 0, col: this.cursor.col }
        await this.scrollTo(metrics.scrollback)
        return 'stay'
      case 'G':
        this.cursor = { row: maxRow, col: this.cursor.col }
        await this.scrollTo(0)
        return 'stay'
      case '0':
        return this.moveTo({ row: this.cursor.row, col: 0 }, metrics)
      case '$':
        return this.motion('line_end', metrics)
      case '^':
        return this.motion('first_non_blank', metrics)
      case 'w':
        return this.motion('next_word_start', metrics)
      case 'b':
        return this.motion('previous_word_start', metrics)
      case 'e':
        return this.motion('next_word_end', metrics)
      case 'W':
        return this.motion('next_big_word_start', metrics)
      case 'B':
        return this.motion('previous_big_word_start', metrics)
      case 'E':
        return this.motion('next_big_word_end', metrics)
      case '{':
        return this.motion('previous_paragraph', metrics)
      case '}':
        return this.motion('next_paragraph', metrics)
      case 'v':
      case ' ':
        this.anchor = { ...this.cursor }
        this.linewise = false
        return 'stay'
      case 'V':
        this.anchor = { ...this.cursor }
        this.linewise = true
        return 'stay'
      case '/':
        this.prompt = { direction: 'forward', text: '' }
        return 'stay'
      case '?':
        this.prompt = { direction: 'backward', text: '' }
        return 'stay'
      case 'n':
      case 'N':
        if (this.query.length === 0) return 'stay'
        await this.search(key === 'n' ? this.direction : this.direction === 'forward' ? 'backward' : 'forward', true, metrics)
        return 'stay'
      default:
        return 'stay'
    }
  }

  private async promptKey(name: string, char: string | undefined, ctrl: boolean): Promise<CopyOutcome> {
    const prompt = this.prompt
    if (prompt === null) return 'stay'
    if (name === 'escape') {
      this.prompt = null
      return 'stay'
    }
    if (name === 'enter') {
      this.prompt = null
      if (prompt.text.length === 0) return 'stay'
      this.query = prompt.text
      this.direction = prompt.direction
      const metrics = this.host.metrics()
      if (metrics !== null) await this.search(prompt.direction, false, metrics)
      return 'stay'
    }
    if (name === 'backspace') prompt.text = prompt.text.slice(0, -1)
    else if (ctrl && char === 'u') prompt.text = ''
    else if (!ctrl && char !== undefined && char.length > 0) prompt.text += char
    return 'stay'
  }

  private async search(direction: 'forward' | 'backward', repeat: boolean, metrics: CopyMetrics): Promise<void> {
    const previous = repeat ? this.currentMatch() : null
    const result = await this.host.call<PaneCopySearchResult>('pane.copy_search', {
      paneId: this.paneId,
      query: this.query,
      direction,
      cursor: this.cursor,
      ...(previous === null ? {} : { previous })
    })
    if (result === null) return
    this.matches = result.matches ?? (result.match === null ? [] : [result.match])
    this.total = result.total ?? this.matches.length
    this.current = result.match === null ? -1 : (result.current ?? 0)
    this.currentGlobal = result.currentGlobal ?? (this.current + 1)
    if (result.match !== null) await this.moveTo(result.match.start, metrics)
  }

  private async motion(motion: WireCopyMotion, metrics: CopyMetrics): Promise<CopyOutcome> {
    const result = await this.host.call<PaneCopyMotionResult>('pane.copy_motion', { paneId: this.paneId, cursor: this.cursor, motion })
    if (result !== null) await this.moveTo(result.cursor, metrics)
    return 'stay'
  }

  /** Move the cursor and scroll just enough to keep it on screen (herdr's `reveal_copy_cursor`). */
  private async moveTo(point: WireTextPoint, metrics: CopyMetrics): Promise<CopyOutcome> {
    const maxRow = metrics.scrollback + metrics.rows - 1
    this.cursor = { row: Math.max(0, Math.min(maxRow, point.row)), col: Math.max(0, Math.min(metrics.cols - 1, point.col)) }
    const top = metrics.scrollback - metrics.offset
    if (this.cursor.row < top) await this.scrollTo(metrics.scrollback - this.cursor.row)
    else if (this.cursor.row > top + metrics.rows - 1) await this.scrollTo(metrics.scrollback - (this.cursor.row - metrics.rows + 1))
    return 'stay'
  }

  /** herdr's page motions: the cursor and the view move together. */
  private async page(delta: number, metrics: CopyMetrics): Promise<void> {
    const maxRow = metrics.scrollback + metrics.rows - 1
    this.cursor = { row: Math.max(0, Math.min(maxRow, this.cursor.row + delta)), col: this.cursor.col }
    await this.scrollTo(metrics.offset - delta)
    const after = this.host.metrics() ?? metrics
    await this.moveTo(this.cursor, after)
  }

  private async scrollTo(offset: number): Promise<void> {
    const metrics = this.host.metrics()
    const clamped = Math.max(0, Math.min(metrics?.scrollback ?? offset, offset))
    if (metrics !== null && clamped === metrics.offset) return
    await this.host.call('pane.scroll', { paneId: this.paneId, offsetFromBottom: clamped })
  }

  /** The selection to copy, ordered: herdr copies the current match when nothing is selected. */
  selectionRange(): { anchor: WireTextPoint; cursor: WireTextPoint } | null {
    const metrics = this.host.metrics()
    if (this.anchor === null) {
      const match = this.currentMatch()
      return match === null ? null : { anchor: match.start, cursor: match.end }
    }
    const [start, end] = this.anchor.row < this.cursor.row || (this.anchor.row === this.cursor.row && this.anchor.col <= this.cursor.col) ? [this.anchor, this.cursor] : [this.cursor, this.anchor]
    if (this.linewise) return { anchor: { row: start.row, col: 0 }, cursor: { row: end.row, col: metrics?.cols ?? 10_000 } }
    // Inclusive of the cell under the cursor, as herdr's selection is.
    return { anchor: start, cursor: { row: end.row, col: end.col + 1 } }
  }

  /** herdr's `exit_copy_mode`: copy if asked, then restore the scroll position copy mode was entered at. */
  private async exit(copy: boolean): Promise<CopyOutcome> {
    if (copy) {
      const range = this.selectionRange()
      if (range !== null) {
        const read = await this.host.call<PaneSelectionReadResult>('pane.selection.read', { paneId: this.paneId, anchor: range.anchor, cursor: range.cursor })
        const text = this.linewise ? (read?.text ?? '').split('\n').map((line) => line.trimEnd()).join('\n') : (read?.text ?? '')
        if (text.length > 0) await this.host.copy(text)
      }
    }
    await this.scrollTo(this.entryOffset)
    return 'exit'
  }

  /** Is this absolute cell inside the selection? */
  private selected(row: number, col: number): boolean {
    if (this.anchor === null) return false
    const [start, end] = this.anchor.row < this.cursor.row || (this.anchor.row === this.cursor.row && this.anchor.col <= this.cursor.col) ? [this.anchor, this.cursor] : [this.cursor, this.anchor]
    if (row < start.row || row > end.row) return false
    if (this.linewise) return true
    if (row === start.row && col < start.col) return false
    if (row === end.row && col > end.col) return false
    return true
  }

  /** Paint the selection, matches and cursor over the pane's cells (herdr's `composition.rs`). */
  render(buffer: ScreenBuffer, inner: Rect, palette: Palette): void {
    const metrics = this.host.metrics()
    if (metrics === null) return
    const top = metrics.scrollback - metrics.offset
    const restyle = (x: number, y: number, style: Style): void => {
      const cell = buffer.get(x, y)
      // A wide character's trailing half is drawn by its head; restyling it alone would split the glyph.
      if (cell.width === 0) return
      buffer.setCell(x, y, cell.char, cell.width, style.fg, style.bg, style.attrs)
    }
    const current = this.currentMatch()
    for (let y = 0; y < Math.min(inner.height, metrics.rows); y++) {
      const row = top + y
      for (let x = 0; x < Math.min(inner.width, metrics.cols); x++) {
        if (this.selected(row, x)) restyle(inner.x + x, inner.y + y, palette.selection)
      }
      for (const match of this.matches) {
        if (match.start.row !== row) continue
        const isCurrent = current !== null && match.start.row === current.start.row && match.start.col === current.start.col
        for (let col = match.start.col; col < match.end.col && col < inner.width; col++) {
          restyle(inner.x + col, inner.y + y, isCurrent ? { ...palette.accent, attrs: ATTR_BOLD } : palette.surface1)
        }
      }
    }
    const cy = this.cursor.row - top
    if (cy >= 0 && cy < inner.height && this.cursor.col < inner.width) {
      restyle(inner.x + this.cursor.col, inner.y + cy, { ...palette.accent, attrs: ATTR_BOLD })
    }
  }

  /** herdr's mode bar text after the ` COPY ` pill. */
  hint(): string {
    if (this.prompt !== null) return `${this.prompt.direction === 'forward' ? '/' : '?'}${this.prompt.text}█   enter search  esc cancel`
    const count = this.current >= 0 ? ` ${this.currentGlobal}/${this.total}` : this.query.length > 0 ? ' 0/0' : ''
    const exit = this.query.length > 0 || this.anchor !== null ? 'esc clear  q exit' : 'q/esc exit'
    return `h/j/k/l w/b/e { } move  / ? search  n/N repeat${count}  v/space ${this.anchor === null ? 'select' : 'selecting'}  y/enter copy  ${exit}`
  }
}
