/**
 * The status-line help that goes with `keys.preset = "simple"`.
 *
 * Two things a one-press preset has to explain, because otherwise it just looks broken:
 *
 * - **macOS Option.** Out of the box, Terminal.app, iTerm2 and friends turn Option+1
 *   into `¡` and Option+R into `®` — a typed character, not an Alt chord — so
 *   `alt+1..9` and `ctrl+alt+…` never arrive. When one of those characters comes in,
 *   the status line says where *this* terminal keeps the setting (once per session).
 * - **The program in the pane.** The shortcuts are taken before the pane sees them.
 *   The first time an agent pane is focused, the status line lists them and says how to
 *   give one back.
 */

/**
 * What Option+key types on a US Mac layout, for the keys the simple preset binds:
 * Option+1..9, and Option+R / C / G / W.
 */
const OPTION_COMPOSED: Readonly<Record<string, string>> = {
  '¡': '1', '™': '2', '£': '3', '¢': '4', '∞': '5', '§': '6', '¶': '7', '•': '8', 'ª': '9',
  '®': 'R', 'ç': 'C', '©': 'G', '∑': 'W'
}

/**
 * Where the "Option sends Alt" setting lives, by `TERM_PROGRAM` (kitty sets its own
 * variable). Terse on purpose: it has to fit on the status line beside the pane count.
 */
export function optionAsMetaAdvice(env: NodeJS.ProcessEnv): string {
  const program = env['TERM_PROGRAM'] ?? ''
  if (program === 'Apple_Terminal') return 'Terminal › Profiles › Keyboard › Use Option as Meta key'
  if (program === 'iTerm.app') return 'iTerm2 › Profiles › Keys › Left Option key: Esc+'
  if (program === 'ghostty') return 'Ghostty config: macos-option-as-alt = true'
  if (program === 'WezTerm') return 'wezterm.lua: send_composed_key_when_left_alt_is_pressed = false'
  if (env['KITTY_WINDOW_ID'] !== undefined || env['TERM'] === 'xterm-kitty') return 'kitty.conf: macos_option_as_alt yes'
  return 'turn on Option as Meta in your terminal'
}

/**
 * The hint for a character that looks like Option was pressed without being sent as
 * Alt, or null. Only on macOS: elsewhere those characters are just characters.
 */
export function optionComposedHint(char: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  if (platform !== 'darwin') return null
  const key = OPTION_COMPOSED[char]
  if (key === undefined) return null
  return `Option+${key} typed ${char}; for shortcuts: ${optionAsMetaAdvice(env)}`
}

/** The one-time notice when an agent pane is first focused under the simple preset. */
export const SIMPLE_KEYS_NOTICE = 'Ctrl+Alt+R/C/G/W, Alt+1..9 skip this pane · see ? keys'
