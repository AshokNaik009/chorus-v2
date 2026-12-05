/**
 * Config bindings -> a live keybinding table.
 *
 * This is the join PHASE-4 criterion 6 asks for: a chord in a TOML file has to end up
 * firing an action. `core` validated the names and shapes; `@leap-chorus/input` owns chord
 * parsing and matching; this is the three lines between them, plus the one thing
 * neither could do alone — reporting a chord that `core`'s shallow check accepted and
 * `parseChord` then refused.
 */

import { prefixEntries, resolveKeymap, type Config } from '@leap-chorus/core'
import { KeybindingTable, parseChord, type Chord, type Key } from '@leap-chorus/input'

export interface Keymap {
  readonly table: KeybindingTable<string>
  /** Navigate mode's keys (`keys.navigate_*`), resolved as direct chords while the mode is on. */
  readonly navigate: KeybindingTable<string>
  /** The first chord that arms prefix bindings, or null when the config named an unreadable one. */
  readonly prefix: Chord | null
  /** Every chord that arms prefix bindings (herdr's `keys.prefix` may list several). */
  readonly prefixes: readonly Chord[]
  /** Chords the config named that could not be parsed. Shown in the status bar. */
  readonly rejected: readonly string[]
}

export function buildKeymap(config: Config): Keymap {
  const table = new KeybindingTable<string>()
  const rejected: string[] = []

  const resolved = resolveKeymap(config)
  for (const entry of resolved.entries) {
    if (!table.bind(entry.chord, entry.dispatch, entry.command)) rejected.push(entry.chord)
  }
  const navigate = new KeybindingTable<string>()
  for (const entry of resolved.navigate) {
    if (!navigate.bind(entry.chord, 'direct', entry.command)) rejected.push(entry.chord)
  }
  const prefixes: Chord[] = []
  for (const chord of resolved.prefixes) {
    const parsed = parseChord(chord)
    if (parsed === null) rejected.push(chord)
    else prefixes.push(parsed)
  }
  // A config object built by hand (tests) can name a prefix `core` never validated.
  if (prefixes.length === 0) for (const entry of prefixEntries(config.keys.prefix)) if (!rejected.includes(entry)) rejected.push(entry)

  return { table, navigate, prefix: prefixes[0] ?? null, prefixes, rejected }
}

/** Does this key press arm the prefix? */
export function isPrefix(keymap: Keymap, key: Key): boolean {
  return keymap.prefixes.some((prefix) => {
    if (key.name !== prefix.name) return false
    if (prefix.char !== undefined && key.char !== prefix.char) return false
    if (prefix.fn !== undefined && key.fn !== prefix.fn) return false
    // Caps Lock and Num Lock describe the keyboard, not the chord; `chordMatches` masks
    // them out and so must this.
    return (key.modifiers & 0b1111) === (prefix.modifiers & 0b1111)
  })
}

/**
 * The bindings to advertise in the status bar, shortest first.
 *
 * Shortest first because the bar has room for six or seven and the single-character
 * ones are the ones worth showing.
 */
export function hintFor(keymap: Keymap, commands: readonly string[]): string {
  const hints: string[] = []
  for (const command of commands) {
    const binding = keymap.table.list().find((entry) => entry.dispatch === 'prefix' && entry.action === command)
    if (binding === undefined) continue
    hints.push(binding.chord.name === 'char' ? (binding.chord.char ?? '?') : binding.chord.name)
  }
  return hints.join(' ')
}
