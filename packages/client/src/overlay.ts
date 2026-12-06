/**
 * herdr's overlay primitives (`popup`, `panel`, `button` in
 * `src/client/shell/overlays.rs`, Apache-2.0; see NOTICE), shared by the phase 17
 * overlays: key help, Go To and the worktree dialogs.
 */

import { ATTR_BOLD } from '@leap-chorus/protocol'
import { BORDER_ALL, PLAIN_BORDER, ScreenBuffer, renderBlock, truncate, type Rect, type Style } from '@leap-chorus/tui'
import type { Palette } from './chrome.js'

/** herdr's `popup_with_width_cap`: `w × h` centred, shrunk to the screen less `widthCap` columns and 2 rows. */
export function centeredPopup(cols: number, rows: number, width: number, height: number, widthCap = 4): Rect | null {
  const w = Math.min(width, Math.max(0, cols - widthCap))
  const h = Math.min(height, Math.max(0, rows - 2))
  if (w < 4 || h < 4) return null
  return { x: Math.floor((cols - w) / 2), y: Math.floor((rows - h) / 2), width: w, height: h }
}

/** herdr's `panel`: fill on the panel surface, square border in `border` (the accent by default). Returns the inside. */
export function drawPanel(buffer: ScreenBuffer, area: Rect, palette: Palette, border?: Style): Rect | null {
  if (area.width < 2 || area.height < 2) return null
  buffer.fill(area, ' ', palette.sidebar)
  return renderBlock(buffer, area, {
    borders: BORDER_ALL,
    chars: PLAIN_BORDER,
    borderStyle: { ...palette.sidebar, fg: (border ?? palette.focusBorder).fg }
  })
}

/** herdr's `button`: the rect on the accent, the label bold and centred. */
export function drawButton(buffer: ScreenBuffer, rect: Rect, label: string, palette: Palette, surface: Style = palette.accent): void {
  const style: Style = { ...surface, attrs: surface.attrs | ATTR_BOLD }
  buffer.fill(rect, ' ', style)
  const shown = truncate(label, rect.width)
  buffer.writeString(rect.x + Math.floor((rect.width - shown.length) / 2), rect.y, shown, style, rect.x + rect.width)
}
