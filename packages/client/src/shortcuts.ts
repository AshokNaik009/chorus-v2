/**
 * Settings → shortcuts: set a herdr action's keys by pressing them.
 *
 * The flow is select an action, press ↵ (or click it), press the keys. `Ctrl+B` then a
 * key records `prefix+<key>`; a plain letter on its own is read the same way, because
 * a direct binding on an unmodified key would eat typing (herdr refuses it); a chord
 * with Ctrl / Alt / Cmd records a direct binding. Before anything is written the
 * dialog shows what the new keys would collide with — the app answers that by
 * resolving the keymap with the change in place, so it is herdr's own collision rule
 * and not a second opinion. ↵ saves to the config's `[keys]`, which then reloads; `r`
 * or the `↺` at the row's end removes the user's line and the default comes back.
 *
 * State only: the app reads the keyboard, translates keys with `herdrKeyName`, and
 * performs the outcomes.
 */

import type { Key } from '@leap-chorus/input'

/** One editable action. */
export interface ShortcutRow {
  /** herdr's action name: the `[keys]` field. */
  readonly action: string
  readonly label: string
  /** The keys in force, herdr's notation, `unset` when none. */
  readonly keys: string
  /** Written in the user's config (so resettable). */
  readonly userSet: boolean
}

export type ShortcutOutcome =
  | { readonly kind: 'none' }
  | { readonly kind: 'redraw' }
  | { readonly kind: 'save-shortcut'; readonly action: string; readonly binding: string }
  | { readonly kind: 'reset-shortcut'; readonly action: string }

const CTRL = 1 << 2
const ALT = 1 << 1
const SHIFT = 1
const CMD = 1 << 3

const NAMED: Readonly<Partial<Record<Key['name'], string>>> = {
  enter: 'enter', tab: 'tab', backspace: 'backspace', left: 'left', right: 'right', up: 'up', down: 'down',
  home: 'home', end: 'end', pageup: 'pageup', pagedown: 'pagedown', delete: 'delete', insert: 'insert'
}
const CHAR_NAMES: Readonly<Record<string, string>> = { ' ': 'space', '-': 'minus', '+': 'plus', '\\': 'backslash', '"': 'double_quote' }

/**
 * A key press in herdr's notation (`ctrl+alt+x`, `shift+n`, `f5`), or null for a key
 * no binding can name. `plain` is true for a key that types something on its own.
 */
export function herdrKeyName(key: Key): { readonly name: string; readonly plain: boolean } | null {
  const mods: string[] = []
  if ((key.modifiers & CTRL) !== 0) mods.push('ctrl')
  if ((key.modifiers & ALT) !== 0) mods.push('alt')
  let shift = (key.modifiers & SHIFT) !== 0
  let base: string | undefined
  if (key.name === 'char' && key.char !== undefined) {
    let char = key.char
    if (shift && !(char >= 'a' && char <= 'z')) {
      // `?` is the key that types it, not "Shift and /": the binding names the symbol.
      char = key.shiftedChar ?? key.text ?? char
      shift = false
    }
    base = CHAR_NAMES[char] ?? ([...char].length === 1 ? char : undefined)
  } else if (key.name === 'backtab') {
    base = 'tab'
    shift = true
  } else if (key.name === 'f' && key.fn !== undefined) {
    base = `f${key.fn}`
  } else {
    base = NAMED[key.name]
  }
  if (base === undefined) return null
  if (shift) mods.push('shift')
  if ((key.modifiers & CMD) !== 0) mods.push('cmd')
  const plain = key.name === 'char' && (key.modifiers & (CTRL | ALT | CMD)) === 0
  return { name: [...mods, base].join('+'), plain }
}

export class ShortcutEditor {
  rows: readonly ShortcutRow[]
  cursor = 0
  /** First row drawn: the list is longer than the dialog. */
  scroll = 0
  /** Waiting for keys for this action; `afterPrefix` once the prefix was pressed. */
  capture: { readonly action: string; afterPrefix: boolean } | null = null
  /** Keys pressed, not yet saved, and what they would collide with. */
  pending: { readonly action: string; readonly binding: string; readonly clash: string | null } | null = null

  constructor(
    rows: readonly ShortcutRow[],
    /** The app's answer to "what would these keys take or break". */
    private readonly clashFor: (action: string, binding: string) => string | null = () => null
  ) {
    this.rows = rows
  }

  get busy(): boolean {
    return this.capture !== null || this.pending !== null
  }

  selected(): ShortcutRow | null {
    return this.rows[this.cursor] ?? null
  }

  /** A key while capturing. `prefix` is the prefix key; `escape` cancels. */
  captureKey(input: { readonly kind: 'prefix' } | { readonly kind: 'escape' } | { readonly kind: 'key'; readonly key: Key }): ShortcutOutcome {
    const capture = this.capture
    if (capture === null) return { kind: 'none' }
    if (input.kind === 'escape') {
      this.capture = null
      return { kind: 'redraw' }
    }
    if (input.kind === 'prefix') {
      if (capture.afterPrefix) return { kind: 'none' }
      capture.afterPrefix = true
      return { kind: 'redraw' }
    }
    const named = herdrKeyName(input.key)
    if (named === null) return { kind: 'none' }
    const binding = capture.afterPrefix || named.plain ? `prefix+${named.name}` : named.name
    this.capture = null
    this.pending = { action: capture.action, binding, clash: this.clashFor(capture.action, binding) }
    return { kind: 'redraw' }
  }

  handleKey(name: string, char: string | undefined): ShortcutOutcome | null {
    if (this.pending !== null) {
      const pending = this.pending
      if (name === 'enter') {
        this.pending = null
        return { kind: 'save-shortcut', action: pending.action, binding: pending.binding }
      }
      if (name === 'escape') {
        this.pending = null
        return { kind: 'redraw' }
      }
      return { kind: 'none' }
    }
    if (name === 'enter') {
      const row = this.selected()
      if (row === null) return { kind: 'none' }
      this.capture = { action: row.action, afterPrefix: false }
      return { kind: 'redraw' }
    }
    if (char === 'r' || name === 'backspace' || name === 'delete') {
      const row = this.selected()
      return row?.userSet === true ? { kind: 'reset-shortcut', action: row.action } : { kind: 'none' }
    }
    // Not ours: the dialog moves the cursor, changes tab, closes.
    return null
  }

  move(delta: number): void {
    this.cursor = Math.max(0, Math.min(this.rows.length - 1, this.cursor + delta))
  }

  /** Keep the cursor inside a window of `visible` rows. */
  follow(visible: number): void {
    if (this.cursor < this.scroll) this.scroll = this.cursor
    if (this.cursor >= this.scroll + visible) this.scroll = this.cursor - visible + 1
    this.scroll = Math.max(0, Math.min(this.scroll, Math.max(0, this.rows.length - visible)))
  }

  /** The prompt line(s) above the list, or null when idle. */
  prompt(prefixLabel: string): readonly string[] | null {
    if (this.capture !== null) {
      const row = this.rows.find((entry) => entry.action === this.capture?.action)
      return this.capture.afterPrefix
        ? [`${row?.label ?? this.capture.action}: ${prefixLabel}, then the key…`, 'esc cancel']
        : [`${row?.label ?? this.capture.action}: press the new keys`, `${prefixLabel} then a key, a letter, or a chord like Ctrl+Alt+X · esc cancel`]
    }
    if (this.pending !== null) {
      const row = this.rows.find((entry) => entry.action === this.pending?.action)
      return [
        `${row?.label ?? this.pending.action} → ${this.pending.binding}`,
        this.pending.clash === null ? 'no clashes · ↵ save · esc cancel' : `${this.pending.clash} · ↵ save anyway · esc cancel`
      ]
    }
    return null
  }
}
