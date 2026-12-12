/**
 * The settings dialog.
 *
 * PHASE-4 shipped no modals, on the grounds that the two candidates then in view — a
 * rename prompt and a confirm-close — "would both be guesses at an interaction language
 * phase 5's agent UI will set". Renaming turned out not to need one; a one-line answer
 * belongs on the status line. *This* needs one: a list you move through, two sections,
 * and a thing that happens when you press enter.
 *
 * ## Shape
 *
 * State and rendering, no I/O. The dialog says what it wants done — apply this theme,
 * install these integrations — and the app performs it. That keeps the RPC calls in
 * one place and lets this be tested by driving keys at a plain object.
 *
 * ## Only sections that do something
 *
 * herdr's dialog has five tabs: theme, indicators, sound, toasts, integrations. This
 * one draws the four that correspond to features this build has; an empty tab would be
 * a menu that lies about what the program can do. (`shortcuts` is ours, not herdr's: see
 * `shortcuts.ts`.)
 */

import { THEMES, type ThemeDefinition } from '@leap-chorus/core'
import { ScreenBuffer, truncate, type Rect, type Style } from '@leap-chorus/tui'
import type { ClaudeModsStatus, IntegrationRecord } from '@leap-chorus/protocol'
import type { Palette } from './chrome.js'
import { ShortcutEditor, type ShortcutOutcome, type ShortcutRow } from './shortcuts.js'

/**
 * The line under the sound toggles.
 *
 * Said "the terminal bell — your terminal decides how it sounds" while that was the
 * mechanism. It no longer is: playback goes through the platform's own audio player,
 * and the bell is only what happens when there is not one.
 */
const SOUND_CAPTION = 'plays through your system audio; falls back to the terminal bell'

/** The toggles in the sound section, and the config paths they write. */
const SOUND_ROWS = [
  { key: 'agentBlocked', path: 'sound.agent-blocked', label: 'ring when an agent needs you' },
  { key: 'agentDone', path: 'sound.agent-done', label: 'ring when an agent finishes' }
] as const satisfies readonly { key: 'agentDone' | 'agentBlocked'; path: string; label: string }[]

/**
 * The toasts section: herdr's `ui.toast.delivery`, one row per value.
 *
 * Off by default, as in herdr — so the in-app card has to be findable somewhere other
 * than the config file, and this is that place.
 */
export type ToastDelivery = 'off' | 'herdr' | 'terminal' | 'system'
const TOAST_ROWS = [
  { value: 'off', label: 'off' },
  { value: 'herdr', label: 'in-app card' },
  { value: 'terminal', label: 'terminal notification' },
  { value: 'system', label: 'system notification' }
] as const satisfies readonly { value: ToastDelivery; label: string }[]
const TOAST_CAPTION = 'when an agent in another pane needs you or finishes'

export type SettingsSection = 'shortcuts' | 'theme' | 'toasts' | 'sound' | 'integrations'

// `shortcuts` first, and it is the section the dialog opens on: the most likely reason
// someone found this dialog at all is that they do not know the keys yet.
export const SETTINGS_SECTIONS: readonly SettingsSection[] = ['shortcuts', 'theme', 'toasts', 'sound', 'integrations']

/**
 * Spell a chord the way a keyboard is labelled.
 *
 * The config writes `C-b` because that is tmux's spelling and what a user types into
 * a binding. Nobody reading a help list knows it. `Ctrl+B` needs no explaining, which
 * is the whole job of this screen.
 */
export function describeChord(chord: string): string {
  return chord
    .split('-')
    .map((part, index, parts) => {
      if (index === parts.length - 1) return part.length === 1 ? part.toUpperCase() : part
      if (part === 'C') return 'Ctrl'
      if (part === 'S') return 'Shift'
      if (part === 'M' || part === 'A') return 'Alt'
      return part
    })
    .join('+')
}

/** What a keystroke asked the app to do. The dialog itself performs nothing. */
export type SettingsOutcome =
  | { readonly kind: 'none' }
  | { readonly kind: 'close' }
  | { readonly kind: 'redraw' }
  | { readonly kind: 'apply-theme'; readonly theme: string }
  | { readonly kind: 'install-integration'; readonly agent: string }
  | { readonly kind: 'set-claude-mods'; readonly workspaceId: string; readonly enabled: boolean }
  | { readonly kind: 'toggle-sound'; readonly path: string; readonly value: boolean }
  | { readonly kind: 'set-toast-delivery'; readonly value: ToastDelivery }
  | ShortcutOutcome

export class SettingsDialog {
  section: SettingsSection = 'shortcuts'
  /** Selection index within the active section. */
  private cursor = 0
  /** Filled by the app from `integration.list`; empty until it answers. */
  integrations: readonly IntegrationRecord[] = []
  claudeMods: ClaudeModsStatus | null = null
  claudeModsWorkspaceId: string | null = null
  claudeModsError: string | null = null
  /** The live sound settings, so the dialog shows what is actually in force. */
  sound: { agentDone: boolean; agentBlocked: boolean } = { agentDone: true, agentBlocked: true }
  /** The live `ui.toast.delivery`. */
  toastDelivery: ToastDelivery = 'off'

  /** The shortcuts page: herdr's actions and their keys, from the live config. */
  readonly shortcuts: ShortcutEditor

  constructor(
    readonly currentTheme: string,
    shortcuts: readonly ShortcutRow[] = [],
    clashFor?: (action: string, binding: string) => string | null,
    /** The prefix as a keyboard spells it, for the shortcuts prompt. */
    readonly prefixLabel = 'Ctrl+B'
  ) {
    this.shortcuts = new ShortcutEditor(shortcuts, clashFor)
  }

  /** Waiting for keys on the shortcuts page: the app sends it every key unfiltered. */
  get capturing(): boolean {
    return this.section === 'shortcuts' && this.shortcuts.capture !== null
  }

  private get rows(): number {
    if (this.section === 'theme') return THEMES.length
    if (this.section === 'shortcuts') return this.shortcuts.rows.length
    if (this.section === 'sound') return SOUND_ROWS.length
    if (this.section === 'toasts') return TOAST_ROWS.length
    return this.integrations.length + (this.hasClaudeMods ? 1 : 0)
  }

  private get hasClaudeMods(): boolean {
    return this.claudeMods !== null || this.claudeModsWorkspaceId !== null
  }

  selectedTheme(): ThemeDefinition | null {
    return this.section === 'theme' ? (THEMES[this.cursor] ?? null) : null
  }

  /**
   * Handle one key.
   *
   * `tab` cycles sections and resets the cursor, because an index into the theme list
   * means nothing in the integrations list — carrying it over would land the selection
   * somewhere arbitrary.
   */
  handleKey(name: string, char: string | undefined): SettingsOutcome {
    if (this.section === 'shortcuts') {
      const outcome = this.shortcuts.handleKey(name, char)
      if (outcome !== null) return outcome
    }
    if (name === 'escape' || char === 'q') return { kind: 'close' }

    if (name === 'tab') {
      const index = SETTINGS_SECTIONS.indexOf(this.section)
      this.section = SETTINGS_SECTIONS[(index + 1) % SETTINGS_SECTIONS.length] as SettingsSection
      this.cursor = 0
      return { kind: 'redraw' }
    }
    if (name === 'up' || char === 'k') {
      // Clamped rather than wrapped: a list you can walk off the end of is a list you
      // lose your place in.
      this.cursor = Math.max(0, this.cursor - 1)
      if (this.section === 'shortcuts') this.shortcuts.move(-1)
      return { kind: 'redraw' }
    }
    if (name === 'down' || char === 'j') {
      this.cursor = Math.min(Math.max(0, this.rows - 1), this.cursor + 1)
      if (this.section === 'shortcuts') this.shortcuts.move(1)
      return { kind: 'redraw' }
    }
    if (name === 'enter') {
      if (this.section === 'theme') {
        const theme = THEMES[this.cursor]
        return theme === undefined ? { kind: 'none' } : { kind: 'apply-theme', theme: theme.name }
      }
      if (this.section === 'toasts') {
        const row = TOAST_ROWS[this.cursor]
        return row === undefined ? { kind: 'none' } : { kind: 'set-toast-delivery', value: row.value }
      }
      if (this.section === 'sound') {
        const row = SOUND_ROWS[this.cursor]
        if (row === undefined) return { kind: 'none' }
        return { kind: 'toggle-sound', path: row.path, value: !this.sound[row.key] }
      }
      if (this.hasClaudeMods && this.cursor === 0) {
        if (this.claudeMods === null) return { kind: 'none' }
        return {
          kind: 'set-claude-mods', workspaceId: this.claudeMods.workspaceId, enabled: !this.claudeMods.enabled
        }
      }
      const entry = this.integrations[this.cursor - (this.hasClaudeMods ? 1 : 0)]
      return entry === undefined ? { kind: 'none' } : { kind: 'install-integration', agent: entry.agent }
    }
    return { kind: 'none' }
  }

  /** A click inside the dialog. Coordinates are absolute. */
  handleClick(column: number, row: number, area: Rect): SettingsOutcome {
    if (this.section === 'shortcuts' && this.shortcuts.busy) {
      // A click mid-capture means "never mind", not a key for the binding.
      this.shortcuts.capture = null
      this.shortcuts.pending = null
      return { kind: 'redraw' }
    }
    const header = area.y + 1
    if (row === header) {
      // Section tabs, laid out the same way `render` lays them out.
      let x = area.x + 2
      for (const section of SETTINGS_SECTIONS) {
        const width = section.length + 2
        if (column >= x && column < x + width) {
          this.section = section
          this.cursor = 0
          return { kind: 'redraw' }
        }
        x += width + 1
      }
      return { kind: 'none' }
    }
    const first = area.y + 4
    if (this.section === 'shortcuts') {
      const index = row - first + this.shortcuts.scroll
      const entry = this.shortcuts.rows[index]
      if (row < first || row >= area.y + area.height - 2 || entry === undefined) return { kind: 'none' }
      this.shortcuts.cursor = index
      // The `↺` at the row's end resets; anywhere else on the row sets new keys.
      if (entry.userSet && column >= area.x + area.width - 5) return { kind: 'reset-shortcut', action: entry.action }
      return this.handleKey('enter', undefined)
    }
    const index = row - first
    if (index >= 0 && index < this.rows) {
      this.cursor = index
      // A click selects *and* commits: a double-click would be two round trips to
      // discover, and every row here is reversible.
      return this.handleKey('enter', undefined)
    }
    return { kind: 'none' }
  }

  render(buffer: ScreenBuffer, area: Rect, palette: Palette): void {
    const inner = { x: area.x + 2, y: area.y, width: area.width - 4, height: area.height }
    buffer.fill(area, ' ', palette.sidebar)

    buffer.writeString(inner.x, area.y, 'settings', palette.paneTitle, area.x + area.width)

    let x = inner.x
    for (const section of SETTINGS_SECTIONS) {
      const label = ` ${section} `
      buffer.writeString(x, area.y + 1, label, section === this.section ? palette.tabActive : palette.tabIdle, area.x + area.width)
      x += label.length + 1
    }

    const rowStyle = (selected: boolean): Style => (selected ? palette.sidebarActive : palette.sidebar)
    let y = area.y + 4
    const limit = area.y + area.height - 2

    if (this.section === 'shortcuts') {
      const editor = this.shortcuts
      const prompt = editor.prompt(this.prefixLabel)
      if (prompt !== null) {
        buffer.writeString(inner.x, area.y + 2, truncate(prompt[0] ?? '', inner.width), palette.paneTitle, area.x + area.width)
        buffer.writeString(inner.x, area.y + 3, truncate(prompt[1] ?? '', inner.width), palette.idleBorder, area.x + area.width)
      }
      editor.follow(limit - y)
      const labelWidth = Math.min(26, Math.floor(inner.width / 2))
      for (let index = editor.scroll; index < editor.rows.length && y < limit; index += 1) {
        const entry = editor.rows[index] as ShortcutRow
        const selected = index === editor.cursor
        const reset = entry.userSet ? ' ↺' : ''
        const keysWidth = inner.width - labelWidth - reset.length
        const text = `${selected ? '▸ ' : '  '}${truncate(entry.label, labelWidth - 3).padEnd(labelWidth - 2, ' ')}` +
          `${truncate(entry.keys, keysWidth).padEnd(keysWidth, ' ')}${reset}`
        buffer.writeString(inner.x, y, text, rowStyle(selected), area.x + area.width)
        y += 1
      }
    } else if (this.section === 'theme') {
      for (const [index, entry] of THEMES.entries()) {
        if (y >= limit) break
        // A tick marks what is *in force*; the highlight marks what is selected. They
        // are different questions and the dialog answers both at once.
        const mark = entry.name === this.currentTheme ? ' ✓' : ''
        const kind = entry.light ? ' (light)' : ''
        buffer.writeString(
          inner.x,
          y,
          truncate(`${index === this.cursor ? '▸ ' : '  '}${entry.name}${mark}${kind}`, inner.width).padEnd(inner.width, ' '),
          rowStyle(index === this.cursor),
          area.x + area.width
        )
        y += 1
      }
    } else if (this.section === 'toasts') {
      for (const [index, row] of TOAST_ROWS.entries()) {
        if (y >= limit) break
        // `(•)` / `( )`: one of these is in force, never several, so radio not checkbox.
        const mark = row.value === this.toastDelivery ? '(•)' : '( )'
        buffer.writeString(
          inner.x,
          y,
          truncate(`${index === this.cursor ? '▸ ' : '  '}${mark} ${row.label}`, inner.width).padEnd(inner.width, ' '),
          rowStyle(index === this.cursor),
          area.x + area.width
        )
        y += 1
      }
      if (y < limit) {
        buffer.writeString(inner.x, y + 1, truncate(TOAST_CAPTION, inner.width), palette.idleBorder, area.x + area.width)
      }
    } else if (this.section === 'sound') {
      for (const [index, row] of SOUND_ROWS.entries()) {
        if (y >= limit) break
        // `[x]` / `[ ]` rather than a colour: a checkbox is readable in one glance and
        // survives a monochrome terminal, which a highlighted row does not.
        const mark = this.sound[row.key] ? '[x]' : '[ ]'
        buffer.writeString(
          inner.x,
          y,
          truncate(`${index === this.cursor ? '▸ ' : '  '}${mark} ${row.label}`, inner.width).padEnd(inner.width, ' '),
          rowStyle(index === this.cursor),
          area.x + area.width
        )
        y += 1
      }
      if (y < limit) {
        buffer.writeString(inner.x, y + 1, truncate(SOUND_CAPTION, inner.width), palette.idleBorder, area.x + area.width)
      }
    } else if (this.integrations.length === 0 && !this.hasClaudeMods) {
      buffer.writeString(inner.x, y, 'no integrations are available', palette.idleBorder, area.x + area.width)
    } else {
      if (this.hasClaudeMods && y < limit) {
        const mark = this.claudeMods?.enabled === true ? '[x]' : '[ ]'
        const health = this.claudeMods?.health ?? (this.claudeModsError === null ? 'loading' : 'unavailable')
        buffer.writeString(inner.x, y++, truncate(
          `${this.cursor === 0 ? '> ' : '  '}${mark} Claude mods (workspace): ${health}`, inner.width
        ), rowStyle(this.cursor === 0), area.x + area.width)
      }
      for (const [index, entry] of this.integrations.entries()) {
        if (y >= limit) break
        const state = entry.installed
          ? entry.installedVersion === entry.availableVersion
            ? 'installed'
            : 'update available'
          : 'not installed'
        const selected = index + (this.hasClaudeMods ? 1 : 0) === this.cursor
        const label = `${selected ? '▸ ' : '  '}${entry.agent} hooks`
        buffer.writeString(inner.x, y, truncate(label, 18).padEnd(18, ' '), rowStyle(selected), area.x + area.width)
        buffer.writeString(inner.x + 18, y, truncate(state, inner.width - 18).padEnd(inner.width - 18, ' '), rowStyle(selected), area.x + area.width)
        y += 1
      }
      if (this.claudeMods !== null) {
        const captions = [
          this.claudeMods.detail,
          'New panes only. /stack and /cache open details.',
          ...(this.claudeMods.claudeVersion === null ? [] : [`Claude ${this.claudeMods.claudeVersion} (preflight only)`]),
          this.claudeMods.mods.map((mod) => `${mod.name} ${mod.version}`).join(' / '),
          'Reads Claude config; masking is not a security boundary.',
          'Enter opts in/out for this workspace. No global edits.'
        ]
        y += 1
        for (const caption of captions) {
          let line = ''
          for (const word of caption.split(' ')) {
            if (line.length > 0 && line.length + word.length + 1 > inner.width) {
              if (y < limit) buffer.writeString(inner.x, y++, truncate(line, inner.width), palette.idleBorder, area.x + area.width)
              line = ''
            }
            line += `${line.length === 0 ? '' : ' '}${word}`
          }
          if (y < limit) buffer.writeString(inner.x, y++, truncate(line, inner.width), palette.idleBorder, area.x + area.width)
        }
      } else if (this.claudeModsError !== null && y < limit) {
        buffer.writeString(inner.x, y, truncate(this.claudeModsError, inner.width), palette.idleBorder, area.x + area.width)
      }
    }

    const footer = area.y + area.height - 1
    const hint =
      this.section === 'shortcuts'
        ? '↑↓ · ↵ set keys · r reset · tab section · esc close'
        : this.section === 'sound'
          ? '↑↓ select · tab section · ↵ toggle · esc close'
        : this.section === 'toasts'
          ? '↑↓ select · tab section · ↵ choose · esc close'
        : this.section === 'theme'
          ? '↑↓ select · tab section · ↵ apply · esc close'
          : '↑↓ select · tab section · ↵ toggle/install · esc close'
    buffer.writeString(inner.x, footer, truncate(hint, inner.width), palette.idleBorder, area.x + area.width)
  }
}

/** Centre the dialog, clamped so it always fits. */
export function settingsArea(cols: number, rows: number): Rect {
  const width = Math.min(62, Math.max(30, cols - 4))
  const height = Math.min(THEMES.length + 10, Math.max(12, rows - 4))
  return {
    x: Math.max(0, Math.floor((cols - width) / 2)),
    y: Math.max(0, Math.floor((rows - height) / 2)),
    width,
    height
  }
}
