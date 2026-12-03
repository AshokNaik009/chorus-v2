/**
 * herdr key-combo strings (`enter`, `ctrl+c`, `shift+tab`, `alt+x`, `f5`, `minus`) to
 * the bytes a pane expects, through the same encoder the client uses for real key
 * presses, so a pane in kitty mode gets kitty sequences.
 *
 * Accepted names follow herdr's socket-api doc: printable keys, special keys, modifier
 * chords with `ctrl`/`control`, `alt`/`option`/`meta`, `shift`, `super`/`cmd`, function
 * keys, and named punctuation (`minus`, `plus`, `space`). `prefix+` strings are refused,
 * as herdr refuses them.
 */
import {
  encodeKey,
  LEGACY_PROTOCOL,
  MOD_ALT,
  MOD_CTRL,
  MOD_NONE,
  MOD_SHIFT,
  MOD_SUPER,
  type Key,
  type KeyboardProtocol,
  type Modifiers
} from '@leap-chorus/input'
import { RequestError } from '../rpc/params.js'

const NAMED: Record<string, Key['name']> = {
  enter: 'enter', return: 'enter', tab: 'tab', backtab: 'backtab', esc: 'escape', escape: 'escape',
  backspace: 'backspace', bs: 'backspace', delete: 'delete', del: 'delete', insert: 'insert',
  home: 'home', end: 'end', pageup: 'pageup', pagedown: 'pagedown', pgup: 'pageup', pgdn: 'pagedown',
  up: 'up', down: 'down', left: 'left', right: 'right'
}
const PUNCTUATION: Record<string, string> = { minus: '-', plus: '+', space: ' ', equal: '=', comma: ',', period: '.' }

export function parseKeyCombo(combo: string): Key {
  const trimmed = combo.trim()
  if (trimmed.toLowerCase().startsWith('prefix')) throw new RequestError('invalid_key', `prefix bindings are not keys: ${combo}`)
  // `+` alone, or a chord ending in `+` (`ctrl++`), means the plus key.
  const parts = trimmed === '+' ? ['+'] : trimmed.endsWith('++') ? [...trimmed.slice(0, -2).split('+'), '+'] : trimmed.split('+')
  const base = parts.pop() ?? ''
  let modifiers: Modifiers = MOD_NONE
  for (const part of parts) {
    switch (part.toLowerCase()) {
      case 'ctrl': case 'control': case 'c': modifiers |= MOD_CTRL; break
      case 'alt': case 'option': case 'meta': case 'opt': case 'm': case 'a': modifiers |= MOD_ALT; break
      case 'shift': case 's': modifiers |= MOD_SHIFT; break
      case 'super': case 'cmd': case 'command': case 'win': case 'd': modifiers |= MOD_SUPER; break
      default: throw new RequestError('invalid_key', `unknown modifier "${part}" in ${combo}`)
    }
  }
  const lower = base.toLowerCase()
  if (lower === 'tab' && (modifiers & MOD_SHIFT) !== 0) return { name: 'backtab', modifiers: modifiers & ~MOD_SHIFT, kind: 'press' }
  const named = NAMED[lower]
  if (named !== undefined) return { name: named, modifiers, kind: 'press' }
  const fn = /^f(\d{1,2})$/u.exec(lower)
  if (fn) return { name: 'f', fn: Number.parseInt(fn[1] as string, 10), modifiers, kind: 'press' }
  const char = PUNCTUATION[lower] ?? ([...base].length === 1 ? base : undefined)
  if (char === undefined) throw new RequestError('invalid_key', `unknown key "${base}" in ${combo}`)
  if (char >= 'A' && char <= 'Z') return { name: 'char', char: char.toLowerCase(), modifiers: modifiers | MOD_SHIFT, kind: 'press', text: char }
  // Plain text a terminal would have produced, so the encoder can send it verbatim.
  const text = modifiers === MOD_NONE || modifiers === MOD_SHIFT ? char : undefined
  return { name: 'char', char, modifiers, kind: 'press', ...(text === undefined ? {} : { text }) }
}

export function encodeKeyCombos(combos: readonly string[], protocol: KeyboardProtocol = LEGACY_PROTOCOL): Buffer {
  return Buffer.concat(combos.map((combo) => encodeKey(parseKeyCombo(combo), protocol)))
}
