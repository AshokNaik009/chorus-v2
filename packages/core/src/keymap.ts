/**
 * The keymap: herdr's `[keys]` resolved into chord -> command bindings.
 *
 * Ported from herdr's `src/config/keybinds.rs` (`validated_keybinds`, `parse_binding_string`,
 * `parse_key_combo`, `reject_binding`, `append_custom_command_bindings`) and the action
 * table in `src/input/keybindings.rs`. What is herdr's here:
 *
 * - **Key notation.** `ctrl+b`, `prefix+shift+n`, `prefix+minus`, `prefix+1..9`, a list
 *   of several, `""` or `[]` to unbind. Modifier and key names are herdr's
 *   (`parse_modifier_token`, `parse_key_combo`).
 * - **Two passes.** Every field the user wrote is registered first, then the defaults;
 *   a default that collides with a user binding is dropped silently, any other
 *   collision is reported in herdr's words ("x: kept keys.a, disabled keys.b").
 * - **Reserved keys.** A prefix binding on the prefix key itself is refused ("pressing
 *   the prefix twice sends a literal prefix key"); a direct binding on an unmodified
 *   printable key is refused as unsafe; navigate-mode keys may not use the prefix or
 *   `esc`.
 * - **Custom commands** (`[[keys.command]]`) bind like actions and carry their index.
 *
 * What is ours: `keys.preset`. herdr's defaults are the default; `"simple"` adds
 * one-press shortcuts on top of them (`SIMPLE_PRESET_DIRECT`); `"tmux"` restores the
 * bindings herdr-ts shipped before phase 16 (PHASE-14 decision 3). Our own
 * `keys.bindings` / `keys.direct-bindings` tables (chord -> command name) still load and
 * layer on top of either preset as user bindings.
 *
 * Bindings come out as our chord notation (`C-b`, `S-Tab`, `N`), which the client's
 * `parseChord` reads; `core` cannot import the input package (see `looksLikeChord`).
 */

import type { Config, ConfigProblem } from './config.js'

/** How a herdr action reaches herdr-ts. */
export interface HerdrKeyAction {
  /** herdr's default (`KeysConfig::default`), herdr's notation; empty means unset. */
  readonly defaults: readonly string[]
  /**
   * The herdr-ts command it runs. `null`: herdr-ts has no such surface yet; the key is
   * parsed and consumed, and says which phase brings it.
   */
  readonly command: string | null
  /** `indexed` expands over 1..9 (`command:N`); `navigate` is navigate mode's own key. */
  readonly kind?: 'indexed' | 'navigate'
  /** For an unported action: what it is and the phase that brings it. */
  readonly pending?: string
}


/**
 * herdr's `keys.*` actions in herdr's registration order (`validated_keybinds`): the
 * order decides which of two colliding bindings is kept.
 */
export const HERDR_KEY_ACTIONS: Readonly<Record<string, HerdrKeyAction>> = {
  navigate_workspace_up: { defaults: ['up'], command: 'navigate.workspace-up', kind: 'navigate' },
  navigate_workspace_down: { defaults: ['down'], command: 'navigate.workspace-down', kind: 'navigate' },
  navigate_pane_left: { defaults: ['h'], command: 'pane.focus-left', kind: 'navigate' },
  navigate_pane_down: { defaults: ['j'], command: 'pane.focus-down', kind: 'navigate' },
  navigate_pane_up: { defaults: ['k'], command: 'pane.focus-up', kind: 'navigate' },
  navigate_pane_right: { defaults: ['l'], command: 'pane.focus-right', kind: 'navigate' },
  help: { defaults: ['prefix+?'], command: 'client.key-help' },
  settings: { defaults: ['prefix+s'], command: 'client.settings' },
  new_workspace: { defaults: ['prefix+shift+n'], command: 'workspace.create' },
  new_worktree: { defaults: ['prefix+shift+g'], command: 'client.new-worktree' },
  open_worktree: { defaults: [], command: 'client.open-worktree' },
  remove_worktree: { defaults: [], command: 'client.remove-worktree' },
  rename_workspace: { defaults: ['prefix+shift+w'], command: 'workspace.rename' },
  close_workspace: { defaults: ['prefix+shift+d'], command: 'workspace.close' },
  workspace_picker: { defaults: ['prefix+w'], command: 'client.workspace-picker' },
  goto: { defaults: ['prefix+g'], command: 'client.goto' },
  detach: { defaults: ['prefix+q'], command: 'client.detach' },
  reload_config: { defaults: ['prefix+shift+r'], command: 'client.reload-config' },
  open_notification_target: { defaults: ['prefix+o'], command: 'client.open-notification-target' },
  previous_workspace: { defaults: [], command: 'workspace.previous' },
  next_workspace: { defaults: [], command: 'workspace.next' },
  previous_agent: { defaults: [], command: 'agent.previous' },
  next_agent: { defaults: [], command: 'agent.next' },
  focus_agent: { defaults: [], command: 'agent.focus', kind: 'indexed' },
  new_tab: { defaults: ['prefix+c'], command: 'tab.create' },
  rename_tab: { defaults: ['prefix+shift+t'], command: 'tab.rename' },
  previous_tab: { defaults: ['prefix+p'], command: 'tab.previous' },
  next_tab: { defaults: ['prefix+n'], command: 'tab.next' },
  move_tab_previous: { defaults: [], command: 'tab.move-previous' },
  move_tab_next: { defaults: [], command: 'tab.move-next' },
  switch_tab: { defaults: ['prefix+1..9'], command: 'tab.switch', kind: 'indexed' },
  switch_workspace: { defaults: [], command: 'workspace.switch', kind: 'indexed' },
  close_tab: { defaults: ['prefix+shift+x'], command: 'tab.close' },
  rename_pane: { defaults: ['prefix+shift+p'], command: 'pane.rename' },
  edit_scrollback: { defaults: ['prefix+e'], command: 'pane.edit-scrollback' },
  clear_pane: { defaults: [], command: 'pane.clear' },
  copy_mode: { defaults: ['prefix+['], command: 'client.copy-mode' },
  focus_pane_left: { defaults: ['prefix+h'], command: 'pane.focus-left' },
  focus_pane_down: { defaults: ['prefix+j'], command: 'pane.focus-down' },
  focus_pane_up: { defaults: ['prefix+k'], command: 'pane.focus-up' },
  focus_pane_right: { defaults: ['prefix+l'], command: 'pane.focus-right' },
  swap_pane_left: { defaults: ['prefix+shift+h'], command: 'pane.swap-left' },
  swap_pane_down: { defaults: ['prefix+shift+j'], command: 'pane.swap-down' },
  swap_pane_up: { defaults: ['prefix+shift+k'], command: 'pane.swap-up' },
  swap_pane_right: { defaults: ['prefix+shift+l'], command: 'pane.swap-right' },
  last_pane: { defaults: [], command: 'pane.focus-last' },
  cycle_pane_next: { defaults: ['prefix+tab'], command: 'pane.focus-next' },
  cycle_pane_previous: { defaults: ['prefix+shift+tab'], command: 'pane.focus-previous' },
  split_vertical: { defaults: ['prefix+v'], command: 'pane.split-right' },
  split_horizontal: { defaults: ['prefix+minus'], command: 'pane.split-down' },
  close_pane: { defaults: ['prefix+x'], command: 'pane.close' },
  zoom: { defaults: ['prefix+z'], command: 'pane.zoom' },
  resize_mode: { defaults: ['prefix+r'], command: 'client.resize-mode' },
  resize_pane_left: { defaults: [], command: 'pane.resize-left' },
  resize_pane_down: { defaults: [], command: 'pane.resize-down' },
  resize_pane_up: { defaults: [], command: 'pane.resize-up' },
  resize_pane_right: { defaults: [], command: 'pane.resize-right' },
  toggle_sidebar: { defaults: ['prefix+b'], command: 'client.collapse-sidebar' }
}

/**
 * herdr-ts's own commands in the herdr preset: herdr has no action for these, so they
 * keep their pre-phase-16 key where herdr leaves it free, and move to the shifted letter
 * where herdr took it (`e` is herdr's edit_scrollback, `g` its Go To, `D` close workspace,
 * `q` detach).
 */
export const HERDR_PRESET_EXTRAS: Readonly<Record<string, string>> = {
  f: 'client.search',
  E: 'client.explorer',
  S: 'client.source-control',
  C: 'client.changes',
  Q: 'client.quit',
  PageUp: 'pane.scroll-up',
  PageDown: 'pane.scroll-down',
  End: 'pane.scroll-bottom'
}

/**
 * `keys.preset = "simple"`: herdr's defaults plus these, with no prefix.
 *
 * For people who will never learn "press Ctrl+B, let go, then press R". The chords are
 * ones a shell or editor rarely wants: Ctrl+Alt+letter, and Alt+digit (which herdr
 * itself offers as `[keys.indexed] tabs = "alt"`). They are preset *defaults*, so a
 * user's own binding on the same chord wins quietly, and
 * `[keys.direct-bindings] "C-A-r" = ""` releases one to the pane.
 * herdr's notation; `indexed` expands over 1..9.
 */
export const SIMPLE_PRESET_DIRECT: readonly { readonly key: string; readonly command: string; readonly kind?: 'indexed' }[] = [
  { key: 'ctrl+alt+r', command: 'client.resize-mode' },
  { key: 'ctrl+alt+c', command: 'client.copy-mode' },
  { key: 'ctrl+alt+g', command: 'client.goto' },
  { key: 'ctrl+alt+w', command: 'client.workspace-picker' },
  { key: 'alt+1..9', command: 'tab.switch', kind: 'indexed' }
]

/**
 * `keys.preset = "tmux"`: herdr-ts's bindings before phase 16, exactly.
 *
 * tmux's defaults where tmux has one, because that is what a user's fingers know.
 * `h/j/k/l` for focus and the shifted forms for resize come from herdr.
 */
export const TMUX_PREFIX_BINDINGS: Readonly<Record<string, string>> = {
  '%': 'pane.split-right',
  '"': 'pane.split-down',
  x: 'pane.close',
  z: 'pane.zoom',
  h: 'pane.focus-left',
  j: 'pane.focus-down',
  k: 'pane.focus-up',
  l: 'pane.focus-right',
  o: 'pane.focus-next',
  Tab: 'pane.focus-next',
  H: 'pane.resize-left',
  J: 'pane.resize-down',
  K: 'pane.resize-up',
  L: 'pane.resize-right',
  '{': 'pane.swap-left',
  '}': 'pane.swap-right',
  PageUp: 'pane.scroll-up',
  PageDown: 'pane.scroll-down',
  End: 'pane.scroll-bottom',
  c: 'tab.create',
  // tmux's names: `,` renames the window, `$` renames the session. Closest analogues
  // here are the tab and the workspace.
  ',': 'tab.rename',
  $: 'workspace.rename',
  // herdr's `prefix+shift+p`. Lowercase `p` is taken by tab.previous, as in tmux.
  P: 'pane.rename',
  // herdr advertises `?` for keybinds and settings; this is the settings half.
  '?': 'client.settings',
  '&': 'tab.close',
  n: 'tab.next',
  p: 'tab.previous',
  w: 'workspace.create',
  ')': 'workspace.next',
  '(': 'workspace.previous',
  s: 'client.toggle-sidebar',
  // `g` for git, as in herdr-sidebar's Source Control view.
  g: 'client.source-control',
  e: 'client.explorer',
  // `f` for find, the third of the sidebar's views.
  f: 'client.search',
  d: 'client.detach',
  // `D` for diff. Uppercase because lowercase `d` is detach, as in tmux.
  D: 'client.changes',
  q: 'client.quit',
  r: 'client.repaint',
  R: 'client.reload-config',
  'C-b': 'client.send-prefix'
}

// ---- key notation -------------------------------------------------------------------

/** herdr's `parse_modifier_token`, as our chord letters. `hyper` has no chord letter here. */
const HERDR_MODIFIERS: Readonly<Record<string, string>> = {
  ctrl: 'C',
  control: 'C',
  shift: 'S',
  alt: 'A',
  option: 'A',
  meta: 'A',
  cmd: 'D',
  command: 'D',
  super: 'D'
}

/** herdr's named keys (`parse_key_combo`), plus the navigation keys our chords already read. */
const HERDR_NAMED: Readonly<Record<string, string>> = {
  space: ' ',
  enter: 'Enter',
  return: 'Enter',
  esc: 'Escape',
  escape: 'Escape',
  tab: 'Tab',
  backspace: 'Backspace',
  bs: 'Backspace',
  left: 'Left',
  right: 'Right',
  up: 'Up',
  down: 'Down',
  minus: '-',
  comma: ',',
  period: '.',
  slash: '/',
  backslash: '\\',
  quote: "'",
  double_quote: '"',
  'double-quote': '"',
  semicolon: ';',
  colon: ':',
  percent: '%',
  ampersand: '&',
  backtick: '`',
  plus: '+',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  delete: 'Delete',
  insert: 'Insert'
}

const MODIFIER_ORDER = ['C', 'A', 'D', 'S']

interface ParsedKey {
  readonly modifiers: ReadonlySet<string>
  /** Our chord base: one character, or a named key (`Tab`, `F5`). */
  readonly base: string
}

function modifiersOf(parts: readonly string[]): Set<string> | null {
  const out = new Set<string>()
  for (const part of parts) {
    const letter = HERDR_MODIFIERS[part.trim().toLowerCase()]
    if (letter === undefined) return null
    out.add(letter)
  }
  return out
}

/** herdr's `parse_key_combo`, into a chord base and modifier letters. */
export function parseHerdrKey(text: string): ParsedKey | null {
  const s = text.trim()
  if (s === '+') return { modifiers: new Set(), base: '+' }
  if (s.endsWith('++')) {
    const modifiers = modifiersOf(s.slice(0, -2).split('+'))
    return modifiers === null || modifiers.size === 0 ? null : { modifiers, base: '+' }
  }
  const modifiers = new Set<string>()
  let key: string | null = null
  for (const raw of s.split('+')) {
    const part = raw.trim()
    if (part.length === 0) return null
    const letter = HERDR_MODIFIERS[part.toLowerCase()]
    if (letter !== undefined) modifiers.add(letter)
    else if (key !== null) return null
    else key = part
  }
  if (key === null) return null
  const lower = key.toLowerCase()
  const named = HERDR_NAMED[lower]
  if (named !== undefined) return { modifiers, base: named }
  const chars = [...key]
  if (chars.length === 1) {
    if (key >= 'A' && key <= 'Z') {
      modifiers.add('S')
      return { modifiers, base: lower }
    }
    return { modifiers, base: key }
  }
  const fn = /^f(\d{1,2})$/u.exec(lower)
  if (fn !== null) {
    const n = Number(fn[1])
    if (n >= 1 && n <= 35) return { modifiers, base: `F${n}` }
  }
  return null
}

/** A parsed key as our chord strings; shift+tab is two (legacy `CSI Z` and kitty's). */
function chordStrings(key: ParsedKey): string[] {
  const letters = MODIFIER_ORDER.filter((letter) => key.modifiers.has(letter))
  const join = (base: string, mods: readonly string[]): string => [...mods, base].join('-')
  if (key.base === 'Tab' && key.modifiers.has('S')) return [join('Tab', letters), join('BackTab', letters)]
  return [join(key.base, letters)]
}

/**
 * Our chord notation, normalized for comparison: modifier letters in a fixed order, an
 * uppercase letter as Shift plus the letter, named keys lowercased.
 */
export function canonicalChord(text: string): string {
  const parts = text.split('-')
  let base: string
  if (parts.length > 1 && parts[parts.length - 1] === '') {
    parts.pop()
    parts.pop()
    base = '-'
  } else {
    base = parts.pop() ?? ''
  }
  const mods = new Set(parts.map((part) => (part.toUpperCase() === 'M' ? 'A' : part.toUpperCase())))
  if (base.length === 1 && base >= 'A' && base <= 'Z') {
    mods.add('S')
    base = base.toLowerCase()
  } else if ([...base].length > 1) {
    base = base.toLowerCase()
    if (base === 'esc') base = 'escape'
  }
  return [...MODIFIER_ORDER.filter((letter) => mods.has(letter)), base].join('-')
}

/** A `keys.prefix` entry (herdr's notation, or our `C-b`) as our chord, or null. */
export function prefixChord(text: string): string | null {
  const herdr = parseHerdrKey(text)
  if (herdr !== null) return chordStrings(herdr)[0] ?? null
  return looksLikeOurChord(text) ? text : null
}

function looksLikeOurChord(text: string): boolean {
  if (text.length === 0) return false
  const parts = text.split('-')
  if (parts.length > 1 && parts[parts.length - 1] === '') {
    parts.pop()
    parts.pop()
  } else {
    const base = parts.pop() ?? ''
    if (base.length === 0) return false
    // A bare word that is not a key our chords know (`not-a-key`, `zzz`).
    if ([...base].length > 1 && !/^(f\d{1,2}|enter|tab|backtab|escape|esc|backspace|delete|insert|home|end|pageup|pagedown|up|down|left|right)$/iu.test(base)) return false
  }
  return parts.every((part) => ['C', 'A', 'M', 'S', 'D'].includes(part.toUpperCase()))
}

/** The configured prefix keys, as written. */
export function prefixEntries(prefix: string | readonly string[]): string[] {
  return (typeof prefix === 'string' ? [prefix] : [...prefix]).map((entry) => entry.trim())
}

/**
 * The effective prefix chords: every readable entry. herdr's fallback to ctrl+b when
 * none is readable happens at validation (`keys.prefix` keeps its default), so an empty
 * list here means a config built by hand named nothing readable.
 */
export function prefixChords(config: Config): string[] {
  const out: string[] = []
  for (const entry of prefixEntries(config.keys.prefix)) {
    const chord = prefixChord(entry)
    if (chord !== null && !out.some((seen) => canonicalChord(seen) === canonicalChord(chord))) out.push(chord)
  }
  return out
}

// ---- resolution -----------------------------------------------------------------------

/** One binding for the client to install. */
export interface BindingEntry {
  readonly chord: string
  readonly dispatch: 'prefix' | 'direct'
  /**
   * A command name from `COMMANDS`, or one with an argument: `tab.switch:3`,
   * `workspace.switch:3`, `agent.focus:3`, `custom.command:0` (an index into
   * `keys.command`), `herdr.unported:<action>` (a herdr action herdr-ts has no surface
   * for yet).
   */
  readonly command: string
  /** The config field it came from, for the key list and diagnostics. */
  readonly field: string
  /** herdr's label for it (`prefix+shift+n`); ours as written for `keys.bindings`. */
  readonly label: string
}

export interface ResolvedKeymap {
  readonly prefixes: readonly string[]
  readonly entries: readonly BindingEntry[]
  /** Navigate mode's own keys (herdr's `navigate` registry): direct chords, read only in that mode. */
  readonly navigate: readonly BindingEntry[]
  readonly problems: readonly ConfigProblem[]
}

type Source = 'user' | 'default'

interface Registered {
  readonly field: string
  readonly source: Source
}

interface Candidate {
  readonly chord: string
  readonly dispatch: 'prefix' | 'direct'
  /** herdr's label for messages: `prefix+shift+n`. */
  readonly label: string
}

class Registry {
  readonly direct = new Map<string, Registered>()
  readonly prefix = new Map<string, Registered>()
  readonly prefixCanon: ReadonlySet<string>

  constructor(prefixes: readonly string[], prefixField: Registered) {
    this.prefixCanon = new Set(prefixes.map(canonicalChord))
    for (const canon of this.prefixCanon) this.direct.set(canon, prefixField)
  }

  table(dispatch: 'prefix' | 'direct'): Map<string, Registered> {
    return dispatch === 'prefix' ? this.prefix : this.direct
  }
}

const cache = new WeakMap<object, ResolvedKeymap>()

/** The bindings a config produces, with herdr's diagnostics. Pure; memoized per config object. */
export function resolveKeymap(config: Config): ResolvedKeymap {
  const cached = cache.get(config)
  if (cached !== undefined) return cached
  const resolved = resolve(config)
  cache.set(config, resolved)
  return resolved
}

function resolve(config: Config): ResolvedKeymap {
  const keys = config.keys
  const problems: ConfigProblem[] = []
  const entries: BindingEntry[] = []
  const navigateEntries: BindingEntry[] = []
  const prefixes = prefixChords(config)
  const prefixUserSet = !(typeof keys.prefix === 'string' && keys.prefix === 'C-b')
  const prefixField: Registered = { field: 'keys.prefix', source: prefixUserSet ? 'user' : 'default' }
  const registry = new Registry(prefixes, prefixField)
  const navigate = new Registry(prefixes, prefixField)
  for (const reserved of ['escape', 'enter', 'tab', 'backtab', 'S-backtab', 'S-tab', 'left', 'right', '1', '2', '3', '4', '5', '6', '7', '8', '9']) {
    navigate.direct.set(reserved, { field: 'navigate reserved keys', source: 'default' })
  }
  const warn = (path: string, message: string, kind: ConfigProblem['kind'] = 'warning'): void => {
    problems.push({ kind, path, message })
  }

  /** herdr's `reject_binding` / `reject_navigate_binding`; true when refused. */
  const reject = (field: string, candidate: Candidate, source: Source, isNavigate: boolean, exempt = false): boolean => {
    const reg = isNavigate ? navigate : registry
    const canon = canonicalChord(candidate.chord)
    if (isNavigate) {
      if (candidate.dispatch === 'prefix') {
        warn(field, `navigate keybinding must not include prefix: ${field} = ${JSON.stringify(candidate.label)}; disabling binding`)
        return true
      }
      if (splitCanonical(canon).base === 'escape') {
        warn(field, `navigate keybinding cannot use esc: ${field} = ${JSON.stringify(candidate.label)}; disabling binding`)
        return true
      }
    } else if (!exempt && candidate.dispatch === 'prefix' && reg.prefixCanon.has(canon)) {
      if (source === 'default' && prefixField.source === 'user') return true
      warn(
        field,
        `reserved keybinding: ${field} = ${JSON.stringify(candidate.label)} uses keys.prefix as the prefix-mode key; pressing the prefix twice sends a literal prefix key, so this binding is disabled`
      )
      return true
    }
    const first = reg.table(candidate.dispatch).get(canon)
    if (first !== undefined) {
      if (source === 'default' && first.source === 'user') return true
      warn(field, `${candidate.label}: kept ${first.field}, disabled ${field}`)
      return true
    }
    if (!isNavigate && candidate.dispatch === 'direct' && unmodifiedPrintable(canon)) {
      warn(
        field,
        `unsafe direct keybinding: ${field} = ${JSON.stringify(candidate.label)} would intercept typing; use ${JSON.stringify(`prefix+${candidate.label}`)} to require the prefix; disabling binding`
      )
      return true
    }
    return false
  }

  const register = (reg: Registry, candidate: Candidate, field: string, source: Source): void => {
    reg.table(candidate.dispatch).set(canonicalChord(candidate.chord), { field, source })
  }

  /** herdr's `parse_action_bindings` (and the indexed / navigate variants). */
  const bindHerdr = (field: string, values: readonly string[], command: string | null, kind: HerdrKeyAction['kind'], source: Source): void => {
    for (const raw of values) {
      const value = raw.trim()
      if (value.length === 0) continue
      const parsed = parseBinding(value)
      if (parsed === null) {
        warn(field, `invalid keybinding: ${field} = ${JSON.stringify(value)}; disabling binding`, 'bad-chord')
        continue
      }
      if (parsed.range && kind !== 'indexed') {
        warn(field, `range keybinding is only valid for indexed actions: ${field} = ${JSON.stringify(value)}; disabling binding`, 'bad-value')
        continue
      }
      for (const candidate of parsed.candidates) {
        if (kind === 'indexed' && !/^[1-9]$/u.test(candidate.base)) {
          warn(field, `indexed keybinding must use 1..9: ${field} = ${JSON.stringify(candidate.label)}; disabling binding`, 'bad-value')
          continue
        }
        const isNavigate = kind === 'navigate'
        if (reject(field, candidate.chords[0] as Candidate, source, isNavigate)) continue
        for (const chord of candidate.chords) {
          register(isNavigate ? navigate : registry, chord, field, source)
          if (isNavigate) {
            if (command !== null) navigateEntries.push({ chord: chord.chord, dispatch: 'direct', command, field, label: chord.label })
            continue
          }
          const target = command === null ? `herdr.unported:${field.slice('keys.'.length)}` : kind === 'indexed' ? `${command}:${candidate.base}` : command
          entries.push({ chord: chord.chord, dispatch: chord.dispatch, command: target, field, label: chord.label })
        }
      }
    }
  }

  /** herdr's `append_legacy_indexed_bindings`: `[keys.indexed] tabs = "alt"` is alt+1..9. */
  const bindLegacyIndexed = (field: string, modifiers: string, command: string, source: Source): void => {
    if (modifiers.trim().length === 0) return
    const mods = modifiersOf(modifiers.trim().split('+'))
    if (mods === null || mods.size === 0 || modifiers.split('+').some((part) => part.trim().length === 0)) {
      warn(field, `invalid indexed keybinding: ${field} = ${JSON.stringify(modifiers)}; disabling binding`, 'bad-chord')
      return
    }
    for (let n = 1; n <= 9; n += 1) {
      const chord = chordStrings({ modifiers: mods, base: String(n) })[0] as string
      const candidate: Candidate = { chord, dispatch: 'direct', label: `${modifiers.trim()}+${n}` }
      if (reject(field, candidate, source, false)) continue
      register(registry, candidate, field, source)
      entries.push({ chord, dispatch: 'direct', command: `${command}:${n}`, field, label: candidate.label })
    }
  }

  /** Our `keys.bindings` / `keys.direct-bindings`: chord -> command, `""` unbinds. */
  const bindOurs = (table: Readonly<Record<string, string>>, dispatch: 'prefix' | 'direct', fieldName: string, source: Source): void => {
    for (const [chord, command] of Object.entries(table)) {
      const field = `${fieldName}."${chord}"`
      const candidate: Candidate = { chord, dispatch, label: chord }
      if (command.length === 0) {
        // An unbind holds the chord against the defaults and binds nothing.
        const reg = registry.table(dispatch)
        if (!reg.has(canonicalChord(chord))) reg.set(canonicalChord(chord), { field, source })
        continue
      }
      if (reject(field, candidate, source, false, command === 'client.send-prefix')) continue
      register(registry, candidate, field, source)
      entries.push({ chord, dispatch, command, field, label: chord })
    }
  }

  // A herdr action the user set replaces its defaults, in either preset; under `tmux`
  // the preset's binding for that command goes with it.
  const userActions = new Set(Object.keys(keys.actions))
  const userCommands = new Set(
    [...userActions].map((name) => HERDR_KEY_ACTIONS[name]?.command).filter((command): command is string => command !== null && command !== undefined)
  )
  const indexed: Readonly<Record<string, [string, string]>> = {
    tabs: ['keys.indexed.tabs', 'tab.switch'],
    workspaces: ['keys.indexed.workspaces', 'workspace.switch'],
    agents: ['keys.indexed.agents', 'agent.focus']
  }
  const legacyFor: Readonly<Record<string, keyof typeof keys.indexed>> = { switch_tab: 'tabs', switch_workspace: 'workspaces', focus_agent: 'agents' }

  for (const source of ['user', 'default'] as const) {
    for (const [name, action] of Object.entries(HERDR_KEY_ACTIONS)) {
      const field = `keys.${name}`
      const written = keys.actions[name]
      if (source === 'user') {
        if (written !== undefined) bindHerdr(field, written, action.command, action.kind, 'user')
        continue
      }
      if (written !== undefined || keys.preset === 'tmux') continue
      // A legacy `[keys.indexed]` entry is user configuration for that target and
      // displaces the modern default (herdr's `apply_indexed!`).
      const legacy = legacyFor[name]
      if (legacy !== undefined && keys.indexed[legacy].trim().length > 0) continue
      bindHerdr(field, action.defaults, action.command, action.kind, 'default')
    }
    if (source === 'user') {
      for (const [name, [field, command]] of Object.entries(indexed)) {
        bindLegacyIndexed(field, keys.indexed[name as keyof typeof keys.indexed], command, 'user')
      }
      keys.commands.forEach((custom, index) => {
        const commandField = `keys.command[${index}].command`
        if (custom.command.trim().length === 0) {
          warn(commandField, `empty custom command: ${commandField}; disabling custom command`, 'bad-value')
          return
        }
        if (custom.type !== 'popup' && (custom.width !== null || custom.height !== null)) {
          warn(`keys.command[${index}]`, `popup size on non-popup custom command: keys.command[${index}]; ignoring width and height`)
        }
        bindHerdr(`keys.command[${index}].key`, custom.key, `custom.command:${index}`, undefined, 'user')
      })
      bindOurs(keys.prefixBindings, 'prefix', 'keys.bindings', 'user')
      bindOurs(keys.directBindings, 'direct', 'keys.direct-bindings', 'user')
      continue
    }
    if (keys.preset === 'tmux') {
      const table = Object.fromEntries(Object.entries(TMUX_PREFIX_BINDINGS).filter(([, command]) => !userCommands.has(command)))
      bindOurs(table, 'prefix', 'keys.preset', 'default')
    } else {
      bindOurs(HERDR_PRESET_EXTRAS, 'prefix', 'keys.preset', 'default')
      if (keys.preset === 'simple') {
        for (const shortcut of SIMPLE_PRESET_DIRECT) {
          // A herdr action the user rebound takes its simple shortcut with it, as the
          // tmux preset's table does.
          if (userCommands.has(shortcut.command)) continue
          bindHerdr('keys.preset.simple', [shortcut.key], shortcut.command, shortcut.kind, 'default')
        }
      }
      // herdr: pressing the prefix twice sends a literal prefix key.
      for (const prefix of prefixes) {
        if (!registry.prefix.has(canonicalChord(prefix))) {
          entries.push({ chord: prefix, dispatch: 'prefix', command: 'client.send-prefix', field: 'keys.prefix', label: 'prefix+prefix' })
        }
      }
    }
  }
  return { prefixes, entries, navigate: navigateEntries, problems }
}

interface ParsedCandidate {
  /** The key without modifiers, for the 1..9 check. */
  readonly base: string
  readonly label: string
  readonly chords: readonly Candidate[]
}

/** herdr's `parse_binding_string`: `prefix+` or not, one key or a `1..9` range. */
function parseBinding(raw: string): { range: boolean; candidates: ParsedCandidate[] } | null {
  const isPrefix = raw.startsWith('prefix+')
  const body = isPrefix ? raw.slice('prefix+'.length) : raw
  const dispatch = isPrefix ? 'prefix' : 'direct'
  const parts = body.split('+').map((part) => part.trim())
  if (parts.includes('1..9')) {
    if (parts.filter((part) => part === '1..9').length > 1) return null
    const mods = modifiersOf(parts.filter((part) => part !== '1..9'))
    if (mods === null) return null
    const candidates: ParsedCandidate[] = []
    for (let n = 1; n <= 9; n += 1) {
      const key: ParsedKey = { modifiers: mods, base: String(n) }
      const label = `${isPrefix ? 'prefix+' : ''}${herdrLabel(key)}`
      candidates.push({ base: String(n), label, chords: chordStrings(key).map((chord) => ({ chord, dispatch, label })) })
    }
    return { range: true, candidates }
  }
  const key = parseHerdrKey(body)
  if (key === null) return null
  const label = `${isPrefix ? 'prefix+' : ''}${herdrLabel(key)}`
  return { range: false, candidates: [{ base: key.base, label, chords: chordStrings(key).map((chord) => ({ chord, dispatch, label })) }] }
}

/** herdr's `format_key_combo`: `ctrl+alt+shift+x`. */
function herdrLabel(key: ParsedKey): string {
  const names: Readonly<Record<string, string>> = { C: 'ctrl', A: 'alt', S: 'shift', D: 'cmd' }
  const base = key.base === ' ' ? 'space' : key.base === 'Escape' ? 'esc' : key.base.length > 1 ? key.base.toLowerCase() : key.base
  return [...['C', 'A', 'S', 'D'].filter((letter) => key.modifiers.has(letter)).map((letter) => names[letter]), base].join('+')
}

/** A canonical chord's modifier letters and base. */
function splitCanonical(canon: string): { mods: string[]; base: string } {
  if (canon === '-') return { mods: [], base: '-' }
  if (canon.endsWith('--')) return { mods: canon.slice(0, -2).split('-'), base: '-' }
  const parts = canon.split('-')
  return { mods: parts.slice(0, -1), base: parts[parts.length - 1] ?? '' }
}

function unmodifiedPrintable(canon: string): boolean {
  const { mods, base } = splitCanonical(canon)
  return [...base].length === 1 && base >= ' ' && mods.every((mod) => mod === 'S')
}

/** Every binding as `BindingEntry`, for the client to install. */
export function bindingEntries(config: Config): BindingEntry[] {
  return [...resolveKeymap(config).entries]
}
