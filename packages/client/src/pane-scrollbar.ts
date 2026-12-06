/**
 * herdr's pane scrollbars (`ui.pane_scrollbars`) and mouse text selection
 * (`ui.copy_on_select`): the geometry and the pure helpers. The app owns the state.
 *
 * Ported from herdr's `src/ui/scrollbar.rs` (`scrollbar_thumb`,
 * `scrollbar_offset_from_thumb_top`), `src/ui/panes.rs` (the reserved gutter) and
 * `src/app/actions.rs` `word_bounds_at_column` (Apache-2.0; see NOTICE).
 */

import type { ScreenBuffer, Rect } from '@leap-chorus/tui'
import type { Palette } from './chrome.js'

export interface ScrollMetrics {
  /** How far the view is scrolled back. */
  readonly offset: number
  /** Rows of history above the screen. */
  readonly max: number
  readonly viewport: number
}

/** herdr's `scrollbar_thumb`: top (relative to the track) and length, or null with no history. */
export function scrollbarThumb(metrics: ScrollMetrics, trackHeight: number): { top: number; len: number } | null {
  if (metrics.max === 0 || trackHeight === 0) return null
  const total = metrics.max + metrics.viewport
  const len = Math.min(trackHeight, Math.max(1, Math.round((metrics.viewport * trackHeight) / total)))
  const maxTop = trackHeight - len
  const fromTop = Math.max(0, metrics.max - metrics.offset)
  const top = maxTop === 0 ? 0 : Math.min(maxTop, Math.max(0, Math.round((fromTop * maxTop) / metrics.max)))
  return { top, len }
}

/** herdr's `scrollbar_offset_from_thumb_top`: the scroll offset that puts the thumb's top at `thumbTop`. */
export function offsetFromThumbTop(metrics: ScrollMetrics, trackHeight: number, thumbTop: number): number {
  if (metrics.max === 0) return 0
  const len = scrollbarThumb(metrics, trackHeight)?.len ?? 1
  const maxTop = trackHeight - Math.min(len, trackHeight)
  if (maxTop === 0) return 0
  const desired = Math.max(0, Math.min(maxTop, thumbTop))
  return Math.max(0, metrics.max - Math.round((desired * metrics.max) / maxTop))
}

/**
 * herdr's gutter rule: with `ui.pane_scrollbars`, the pane's last column is reserved,
 * except on the alternate screen or in a pane four columns wide or less.
 */
export function reservesGutter(enabled: boolean, inner: Rect, alternate: boolean): boolean {
  return enabled && !alternate && inner.width > 4
}

/** herdr's track `▕` and thumb (`▐` focused, `▕` unfocused), drawn in the gutter column. */
export function renderPaneScrollbar(buffer: ScreenBuffer, track: Rect, metrics: ScrollMetrics, focused: boolean, palette: Palette): void {
  const thumb = scrollbarThumb(metrics, track.height)
  if (thumb === null) return
  const trackFg = focused ? palette.idleBorder.fg : palette.surface1.bg
  const thumbFg = focused ? palette.paneTitle.fg : palette.idleBorder.fg
  for (let y = 0; y < track.height; y++) {
    const inThumb = y >= thumb.top && y < thumb.top + thumb.len
    buffer.setCell(track.x, track.y + y, inThumb && focused ? '▐' : '▕', 1, inThumb ? thumbFg : trackFg, -1, 0)
  }
}

/**
 * herdr's `word_bounds_at_column`, in priority order: an `http(s)://` URL (trailing
 * `"'\`.,;:!?` trimmed, a closing bracket only when unbalanced), a quoted span holding
 * `/`, else the token between whitespace and `| ( ) [ ] { } , ; !`, with wrapper
 * characters trimmed. Returns `[start, end)` string offsets, or null on a blank.
 */
export function wordBoundsAt(line: string, col: number): [number, number] | null {
  if (col < 0 || col >= line.length || /\s/u.test(line[col] ?? ' ')) return null
  for (const match of line.matchAll(/https?:\/\/\S+/gu)) {
    const start = match.index
    let end = start + match[0].length
    if (col < start || col >= end) continue
    while (end > start && /["'`.,;:!?]/u.test(line[end - 1] ?? '')) end -= 1
    for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']] as const) {
      const text = line.slice(start, end)
      if (text.endsWith(close) && text.split(open).length < text.split(close).length) end -= 1
    }
    if (col < end) return [start, end]
  }
  for (const match of line.matchAll(/(["'`])([^"'`]*\/[^"'`]*)\1/gu)) {
    const start = match.index + 1
    const end = start + (match[2]?.length ?? 0)
    if (col >= start && col < end) return [start, end]
  }
  const delimiter = /[\s|()[\]{},;!]/u
  let start = col
  while (start > 0 && !delimiter.test(line[start - 1] ?? ' ')) start -= 1
  let end = col + 1
  while (end < line.length && !delimiter.test(line[end] ?? ' ')) end += 1
  while (start < end && /["'`<]/u.test(line[start] ?? '')) start += 1
  while (end > start && /["'`>.:]/u.test(line[end - 1] ?? '')) end -= 1
  return end > start ? [start, end] : null
}
