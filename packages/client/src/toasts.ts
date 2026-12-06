/**
 * herdr's in-app toasts: the notification card (`ui.toast.delivery = "herdr"`,
 * `ui.toast.herdr.position`) and the clipboard toast (`ui.toast.clipboard.*`).
 *
 * Ported from herdr's `src/client/shell/notifications.rs` (`render_notification_card`),
 * `src/client/shell/notification_policy.rs` (durations, one visible card, a FIFO queue
 * of eight, a newer event for the same pane replacing the older) and `src/ui/status.rs`
 * (`render_copy_feedback_buffer`), Apache-2.0; see NOTICE.
 */

import { ATTR_BOLD } from '@leap-chorus/protocol'
import { BORDER_ALL, PLAIN_BORDER, ScreenBuffer, renderBlock, truncate, type Rect, type Style } from '@leap-chorus/tui'
import type { Palette } from './chrome.js'

export type ToastKind = 'attention' | 'finished' | 'custom'

export interface Toast {
  readonly kind: ToastKind
  readonly title: string
  readonly body: string
  /** The pane `open_notification_target` focuses, when there is one. */
  readonly paneId: string | null
  /** `notification.show`'s own position, over `ui.toast.herdr.position`. */
  readonly position?: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
}

/** herdr's durations: needs-attention 8 s, finished 5 s, custom 5 s. */
const DURATION_MS: Readonly<Record<ToastKind, number>> = { attention: 8000, finished: 5000, custom: 5000 }
const QUEUE_LIMIT = 8

export class NotificationToasts {
  private visible: (Toast & { until: number }) | null = null
  private readonly queue: Toast[] = []

  constructor(private readonly now: () => number = Date.now) {}

  /** herdr: a newer event for the same pane replaces the older, visible or queued. */
  push(toast: Toast): void {
    if (toast.paneId !== null) {
      if (this.visible !== null && this.visible.paneId === toast.paneId) {
        this.visible = { ...toast, until: this.now() + DURATION_MS[toast.kind] }
        return
      }
      const queued = this.queue.findIndex((entry) => entry.paneId === toast.paneId)
      if (queued >= 0) {
        this.queue[queued] = toast
        return
      }
    }
    if (this.current() === null) {
      this.visible = { ...toast, until: this.now() + DURATION_MS[toast.kind] }
      return
    }
    this.queue.push(toast)
    if (this.queue.length > QUEUE_LIMIT) this.queue.shift()
  }

  /** The card on screen now, promoting the next queued one when the last expired. */
  current(): Toast | null {
    const at = this.now()
    while (this.visible !== null && this.visible.until <= at) {
      const next = this.queue.shift()
      this.visible = next === undefined ? null : { ...next, until: at + DURATION_MS[next.kind] }
    }
    return this.visible
  }

  /** Milliseconds until the visible card expires, for the redraw timer. */
  remainingMs(): number | null {
    return this.current() === null ? null : Math.max(0, (this.visible?.until ?? 0) - this.now())
  }

  /** herdr's `focus_visible_notification`: remove the card, promote the next. */
  dismiss(): Toast | null {
    const shown = this.current()
    if (shown === null) return null
    const next = this.queue.shift()
    this.visible = next === undefined ? null : { ...next, until: this.now() + DURATION_MS[next.kind] }
    return shown
  }
}

/** herdr's `render_notification_card`. Returns the card's rect (a click there opens the target). */
export function renderNotificationCard(
  buffer: ScreenBuffer,
  area: Rect,
  toast: Toast,
  position: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right',
  palette: Palette
): Rect | null {
  if (area.width <= 0 || area.height <= 0) return null
  const width = Math.min(Math.max(toast.title.length, toast.body.length) + 6, area.width)
  const height = Math.min(toast.body.length === 0 ? 3 : 4, area.height)
  const x = position.endsWith('left') ? area.x : area.x + area.width - width
  const maxY = Math.max(area.y, area.y + area.height - height)
  const y = Math.min(maxY, Math.max(area.y, position.startsWith('top') ? area.y : area.y + area.height - height))
  const rect: Rect = { x, y, width, height }
  const panel: Style = palette.sidebar
  buffer.fill(rect, ' ', panel)
  const inner = renderBlock(buffer, rect, { borders: BORDER_ALL, chars: PLAIN_BORDER, borderStyle: { ...panel, fg: palette.idleBorder.fg } })
  const dot = toast.kind === 'attention' ? palette.agent['blocked'] : toast.kind === 'finished' ? palette.agent['done'] : palette.focusBorder
  const right = inner.x + inner.width
  buffer.writeString(inner.x, inner.y, '●', { ...panel, fg: (dot ?? palette.focusBorder).fg }, right)
  buffer.writeString(inner.x + 2, inner.y, truncate(toast.title, Math.max(0, inner.width - 2)), { ...panel, fg: palette.paneTitle.fg, attrs: ATTR_BOLD }, right)
  if (toast.body.length > 0 && inner.height > 1) {
    buffer.writeString(inner.x + 2, inner.y + 1, truncate(toast.body, Math.max(0, inner.width - 2)), { ...panel, fg: palette.idleBorder.fg }, right)
  }
  return rect
}

/** herdr's clipboard toast: 2 s. */
export const CLIPBOARD_TOAST_MS = 2000

/** herdr's `render_copy_feedback_buffer`: `● <message>` in a green box, three rows tall. */
export function renderClipboardToast(
  buffer: ScreenBuffer,
  area: Rect,
  message: string,
  position: 'top-left' | 'top-center' | 'top-right' | 'bottom-left' | 'bottom-center' | 'bottom-right',
  palette: Palette
): void {
  if (area.width <= 0 || area.height <= 0) return
  const width = Math.min(message.length + 4, area.width)
  const height = Math.min(3, area.height)
  const x = position.endsWith('left') ? area.x : position.endsWith('center') ? area.x + Math.floor((area.width - width) / 2) : area.x + area.width - width
  const y = position.startsWith('top') ? area.y : area.y + Math.max(0, area.height - height)
  const rect: Rect = { x, y, width, height }
  const panel: Style = palette.sidebar
  const green = (palette.agent['done'] ?? palette.focusBorder).fg
  buffer.fill(rect, ' ', panel)
  const inner = renderBlock(buffer, rect, { borders: BORDER_ALL, chars: PLAIN_BORDER, borderStyle: { ...panel, fg: green } })
  if (inner.height <= 0) return
  const right = inner.x + inner.width
  buffer.writeString(inner.x, inner.y, '●', { ...panel, fg: green }, right)
  buffer.writeString(inner.x + 2, inner.y, truncate(message.slice(2), Math.max(0, inner.width - 2)), { ...panel, fg: palette.paneTitle.fg, attrs: ATTR_BOLD }, right)
}
