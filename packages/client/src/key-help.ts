/**
 * herdr's key-help overlay (`keys.help`, `prefix+?`): every binding in force, grouped as
 * herdr groups them, filterable with `/`.
 *
 * Ported from herdr's `src/input/keybind_help.rs` (`keybind_help_groups`,
 * `filter_keybind_help_groups`) and `render_help_overlay` in
 * `src/client/shell/overlays.rs` (Apache-2.0; see NOTICE). The labels, group names,
 * search line and footers are herdr's words. herdr-ts adds one group, `herdr-ts`, for
 * its own commands (search, explorer, source control) that herdr has no action for.
 */

import { HERDR_KEY_ACTIONS, type ResolvedKeymap } from '@leap-chorus/core'
import { ATTR_BOLD } from '@leap-chorus/protocol'
import { ScreenBuffer, truncate, type Rect, type Style } from '@leap-chorus/tui'
import type { Palette } from './chrome.js'
import { centeredPopup, drawPanel, drawButton } from './overlay.js'
import { renderScrollbar } from './scrollview.js'

export type KeyHelpEntry = readonly [key: string, label: string]
export type KeyHelpGroup = readonly [group: string, entries: readonly KeyHelpEntry[]]

/** The labels every entry bound to `command` (or written under herdr's `keys.<action>`) has. */
export function labelsFor(keymap: ResolvedKeymap, action: string): string {
  const command = HERDR_KEY_ACTIONS[action]?.command ?? null
  const field = `keys.${action}`
  const fromField = keymap.entries.filter((entry) => entry.field === field)
  const base = fromField.length > 0 ? fromField : command === null ? [] : keymap.entries.filter((entry) => entry.command === command && entry.field.startsWith('keys.'))
  // `keys.preset = "simple"`'s one-press shortcuts sit beside the action's own keys.
  const simple = command === null || fromField.length === 0
    ? []
    : keymap.entries.filter((entry) => entry.field === 'keys.preset.simple' && (entry.command === command || entry.command.startsWith(`${command}:`)))
  const entries = [...base, ...simple]
  if (entries.length === 0) return 'unset'
  const labels = entries.map((entry) => (entry.field.startsWith('keys.bindings') || entry.field === 'keys.preset' ? `prefix+${entry.label}` : entry.label))
  return indexedRuns([...new Set(labels)]).join(' / ')
}

/** herdr's `indexed_label`: nine labels ending 1..9 with one stem read `stem1..9`. */
function indexedRuns(labels: readonly string[]): string[] {
  const out: string[] = []
  for (let index = 0; index < labels.length; ) {
    const run = labels.slice(index, index + 9)
    const stem = run.length === 9 ? run[0]?.replace(/1$/u, '') : undefined
    if (stem !== undefined && run[0]?.endsWith('1') === true && run.every((label, offset) => label === `${stem}${offset + 1}`)) {
      out.push(`${stem}1..9`)
      index += 9
    } else {
      out.push(labels[index] as string)
      index += 1
    }
  }
  return out
}

function navigateLabel(keymap: ResolvedKeymap, action: string): string {
  const labels = keymap.navigate.filter((entry) => entry.field === `keys.${action}`).map((entry) => entry.label)
  return labels.length === 0 ? 'unset' : labels.join(' / ')
}

/** herdr's `keybind_help_groups`, read from the resolved keymap. */
export function keyHelpGroups(
  keymap: ResolvedKeymap,
  prefixLabels: readonly string[],
  customCommands: readonly { label: string; description: string | null }[]
): KeyHelpGroup[] {
  const k = (action: string): string => labelsFor(keymap, action)
  const groups: KeyHelpGroup[] = [
    [
      'global',
      [
        [prefixLabels.join(' / '), 'prefix mode'],
        [k('help'), 'keybinds'],
        [k('settings'), 'settings'],
        [k('detach'), 'detach'],
        [k('reload_config'), 'reload config'],
        [k('open_notification_target'), 'open notification target']
      ]
    ],
    [
      'navigation',
      [
        ['esc', 'back'],
        [`${navigateLabel(keymap, 'navigate_workspace_up')} / ${navigateLabel(keymap, 'navigate_workspace_down')}`, 'workspace list'],
        [
          `${navigateLabel(keymap, 'navigate_pane_left')} / ${navigateLabel(keymap, 'navigate_pane_down')} / ${navigateLabel(keymap, 'navigate_pane_up')} / ${navigateLabel(keymap, 'navigate_pane_right')} / left / right`,
          'move focus'
        ],
        ['tab / shift+tab', 'cycle pane'],
        ['enter', 'open workspace'],
        ['1..9', 'switch workspace']
      ]
    ],
    [
      'workspaces / tabs',
      [
        [k('workspace_picker'), 'workspace navigation'],
        [k('goto'), 'session navigator'],
        [k('new_workspace'), 'new workspace'],
        [k('new_worktree'), 'new worktree'],
        [k('open_worktree'), 'open worktree'],
        [k('remove_worktree'), 'delete worktree checkout'],
        [k('rename_workspace'), 'rename workspace'],
        [k('close_workspace'), 'close workspace'],
        [k('previous_workspace'), 'previous workspace'],
        [k('next_workspace'), 'next workspace'],
        [k('switch_workspace'), 'switch workspace 1-9'],
        [k('previous_agent'), 'previous agent'],
        [k('next_agent'), 'next agent'],
        [k('focus_agent'), 'focus agent 1-9'],
        [k('new_tab'), 'new tab'],
        [k('rename_tab'), 'rename tab'],
        [k('previous_tab'), 'previous tab'],
        [k('next_tab'), 'next tab'],
        [k('move_tab_previous'), 'move tab left'],
        [k('move_tab_next'), 'move tab right'],
        [k('switch_tab'), 'switch tab 1-9'],
        [k('close_tab'), 'close tab']
      ]
    ],
    [
      'panes',
      [
        [k('split_vertical'), 'split vertical'],
        [k('split_horizontal'), 'split horizontal'],
        [k('close_pane'), 'close pane'],
        [k('rename_pane'), 'rename pane'],
        [k('edit_scrollback'), 'edit scrollback'],
        [k('clear_pane'), 'clear pane'],
        [k('copy_mode'), 'copy mode'],
        [k('zoom'), 'zoom pane'],
        [k('resize_mode'), 'resize mode'],
        [k('resize_pane_left'), 'resize pane left'],
        [k('resize_pane_down'), 'resize pane down'],
        [k('resize_pane_up'), 'resize pane up'],
        [k('resize_pane_right'), 'resize pane right'],
        [k('toggle_sidebar'), 'toggle sidebar'],
        [k('focus_pane_left'), 'focus pane left'],
        [k('focus_pane_down'), 'focus pane down'],
        [k('focus_pane_up'), 'focus pane up'],
        [k('focus_pane_right'), 'focus pane right'],
        [k('cycle_pane_next'), 'cycle pane next'],
        [k('cycle_pane_previous'), 'cycle pane previous'],
        [k('last_pane'), 'last pane']
      ]
    ]
  ]
  // herdr-ts's own commands, wherever they are bound (the herdr preset's extras, or
  // the tmux preset's table).
  const ownCommands: readonly [string, string][] = [
    ['client.search', 'search'],
    ['client.explorer', 'file explorer'],
    ['client.source-control', 'source control'],
    ['client.changes', 'changes'],
    ['client.quit', 'quit'],
    ['pane.scroll-up', 'scroll up'],
    ['pane.scroll-down', 'scroll down'],
    ['pane.scroll-bottom', 'scroll to bottom']
  ]
  const own: KeyHelpEntry[] = []
  for (const [command, label] of ownCommands) {
    const bound = keymap.entries.filter((entry) => entry.command === command)
    if (bound.length === 0) continue
    own.push([bound.map((entry) => (entry.dispatch === 'prefix' ? `prefix+${entry.label}` : entry.label)).join(' / '), label])
  }
  if (own.length > 0) groups.push(['herdr-ts', own])
  if (keymap.entries.some((entry) => entry.field === 'keys.preset.simple')) {
    groups.push(['simple keys', [
      ['ctrl+alt+r/c/g/w, alt+1..9', 'taken before the pane sees them'],
      ['"C-A-r" = ""', 'under [keys.direct-bindings]: give one back']
    ]])
  }
  if (customCommands.length > 0) groups.push(['custom', customCommands.map((custom) => [custom.label, custom.description ?? 'custom command'] as const)])
  return groups
}

/** herdr's `filter_keybind_help_groups`: case-insensitive substring on key or label; group names do not match. */
export function filterKeyHelpGroups(groups: readonly KeyHelpGroup[], query: string): KeyHelpGroup[] {
  if (query.length === 0) return [...groups]
  const needle = query.toLowerCase()
  return groups
    .map(([group, entries]) => [group, entries.filter(([key, label]) => key.toLowerCase().includes(needle) || label.toLowerCase().includes(needle))] as const)
    .filter(([, entries]) => entries.length > 0)
}

export type KeyHelpOutcome = 'none' | 'close'

export class KeyHelp {
  query = ''
  searching = false
  private scroll = 0
  private maxScroll = 0

  constructor(private readonly groups: readonly KeyHelpGroup[]) {}

  /** herdr's `overlay_input.rs` help keys. */
  handleKey(name: string, char: string | undefined, ctrl: boolean): KeyHelpOutcome {
    if (this.searching) {
      if (name === 'escape') {
        this.query = ''
        this.searching = false
        this.scroll = 0
        return 'none'
      }
      if (name === 'enter') return 'close'
      if (name === 'up' || (ctrl && char === 'p')) return this.scrollBy(-1)
      if (name === 'down' || (ctrl && char === 'n')) return this.scrollBy(1)
      if (name === 'pageup') return this.scrollBy(-8)
      if (name === 'pagedown') return this.scrollBy(8)
      if (name === 'backspace') {
        this.query = this.query.slice(0, -1)
        this.scroll = 0
        return 'none'
      }
      if (ctrl && char === 'u') {
        this.query = ''
        this.scroll = 0
        return 'none'
      }
      if (!ctrl && char !== undefined && char.length > 0) {
        this.query += char
        this.scroll = 0
      }
      return 'none'
    }
    if (name === 'escape' || name === 'enter' || (!ctrl && char === '?')) return 'close'
    if (name === 'home') {
      this.scroll = 0
      return 'none'
    }
    if (name === 'end') {
      this.scroll = this.maxScroll
      return 'none'
    }
    if (name === 'up' || (!ctrl && char === 'k')) return this.scrollBy(-1)
    if (name === 'down' || (!ctrl && char === 'j')) return this.scrollBy(1)
    if (name === 'pageup') return this.scrollBy(-8)
    if (name === 'pagedown') return this.scrollBy(8)
    if (!ctrl && char === '/') this.searching = true
    return 'none'
  }

  /** Mouse wheel over the overlay. */
  scrollBy(delta: number): KeyHelpOutcome {
    this.scroll = Math.max(0, Math.min(this.maxScroll, this.scroll + delta))
    return 'none'
  }

  /** herdr's `popup(area, 76, 22)`. */
  area(cols: number, rows: number): Rect | null {
    return centeredPopup(cols, rows, 76, 22)
  }

  render(buffer: ScreenBuffer, cols: number, rows: number, palette: Palette): Rect | null {
    const outer = this.area(cols, rows)
    if (outer === null) return null
    const inner = drawPanel(buffer, outer, palette)
    if (inner === null || inner.width < 20 || inner.height < 6) return outer
    const panel = palette.sidebar
    const right = inner.x + inner.width
    buffer.writeString(inner.x, inner.y, 'keybinds', { ...panel, fg: palette.paneTitle.fg, attrs: ATTR_BOLD }, right)
    drawButton(buffer, { x: right - 13, y: inner.y, width: 13, height: 1 }, this.searching ? ' esc back ' : ' esc close ', palette)
    const searchLine = this.searching ? ` / ${this.query}█` : ' / press / to filter by command or shortcut'
    buffer.writeString(inner.x, inner.y + 1, truncate(searchLine, inner.width), this.searching ? { ...panel, fg: palette.paneTitle.fg } : { ...panel, fg: palette.idleBorder.fg }, right)

    const body: Rect = { x: inner.x, y: inner.y + 3, width: inner.width, height: Math.max(0, inner.height - 5) }
    const lines = this.lines(palette)
    const needsBar = lines.length > body.height
    const textWidth = needsBar ? body.width - 1 : body.width
    this.maxScroll = Math.max(0, lines.length - body.height)
    this.scroll = Math.min(this.scroll, this.maxScroll)
    for (let row = 0; row < body.height; row++) {
      const line = lines[this.scroll + row]
      if (line === undefined) break
      let x = body.x
      for (const [text, style] of line) {
        const room = body.x + textWidth - x
        if (room <= 0) break
        const shown = truncate(text, room)
        buffer.writeString(x, body.y + row, shown, style, body.x + textWidth)
        x += shown.length
      }
    }
    if (needsBar) renderScrollbar(buffer, { x: body.x + body.width - 1, y: body.y, width: 1, height: body.height }, this.scroll, lines.length, palette)
    const footer = this.searching
      ? ' edit ←→/home/end · kill ^u/^k · yank ^y · scroll ↑↓ · back esc'
      : ' search / · scroll j/k/↑↓/pgup/pgdn · close esc/enter'
    buffer.writeString(inner.x, inner.y + inner.height - 1, truncate(footer, inner.width), { ...panel, fg: palette.idleBorder.fg }, right)
    return outer
  }

  /** herdr's `help_lines`: group header in bold accent, then padded keys in bold mauve and labels. */
  private lines(palette: Palette): (readonly [string, Style][])[] {
    const panel = palette.sidebar
    const groups = filterKeyHelpGroups(this.groups, this.query)
    if (groups.length === 0) return [[[' no matching keybinds', { ...panel, fg: palette.idleBorder.fg }]]]
    const keyWidth = Math.max(8, ...groups.flatMap(([, entries]) => entries.map(([key]) => key.length)))
    const out: (readonly [string, Style][])[] = []
    for (const [group, entries] of groups) {
      out.push([[` ${group}`, { ...panel, fg: palette.focusBorder.fg, attrs: ATTR_BOLD }]])
      for (const [key, label] of entries) {
        out.push([
          [` ${key.padEnd(keyWidth, ' ')} `, { ...panel, fg: palette.mauve.bg, attrs: ATTR_BOLD }],
          [label, { ...panel, fg: palette.paneTitle.fg }]
        ])
      }
      out.push([['', panel]])
    }
    return out
  }
}
