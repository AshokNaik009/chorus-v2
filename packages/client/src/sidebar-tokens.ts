/**
 * herdr's token-composed sidebar rows: `ui.sidebar.spaces.rows`, `ui.sidebar.agents.rows`
 * and `rows_by_agent`.
 *
 * Ported from herdr's `src/ui/sidebar/tokens.rs` (`agent_rows`, `space_rows`,
 * `separator`), `src/config/sidebar/rules.rs` (`matching_style`) and `src/ui/sidebar.rs`
 * (`resolved_token_spans`) (Apache-2.0; see NOTICE). What is herdr's:
 *
 * - **Tokens.** Built-ins by name, `$name` for a custom value; a token whose value is
 *   missing is dropped, and a row left with nothing is dropped with it.
 * - **Styles and rules.** `{ token, fg, bold, dim, rules }`; the first rule whose
 *   condition (`equals` / `contains` / `starts_with`, optionally `ignore_case`; `gt` /
 *   `lt` on a number) matches patches the style, or removes the token with `hide`.
 * - **Separators.** `" "` after the state icon and before git status, `" · "` otherwise.
 * - **Shrink to fit.** Icons and git counts keep their width; text tokens give way,
 *   later ones first, and the room left is shared out a cell at a time.
 *
 * What is not here yet: custom `$tokens` have no source in herdr-ts (herdr fills them
 * from `agent.view.set` and plugins — phase 20), so they resolve as missing, which is
 * herdr's behaviour for a token nobody set. `machine` is herdr's multi-machine name and
 * is always missing here, as in a single-machine herdr.
 */

import { ATTR_BOLD, ATTR_DIM, rgbColor, stringWidth, truncate, type Style } from '@leap-chorus/tui'

interface TokenStyle {
  readonly fg?: number
  readonly bold?: boolean
  readonly dim?: boolean
}

interface Rule {
  readonly test: (value: string, numeric: () => number | null) => boolean
  readonly style: TokenStyle
  readonly hide: boolean
}

export interface ConfiguredToken {
  /** `state_icon`, `workspace`, …, or `$name`. */
  readonly name: string
  readonly style: TokenStyle
  readonly rules: readonly Rule[]
}

export type TokenKind = 'state_icon' | 'state_text' | 'machine' | 'workspace' | 'tab' | 'pane' | 'agent' |
  'terminal_title' | 'branch' | 'git_status' | 'custom'

export interface ResolvedToken {
  readonly kind: TokenKind
  readonly text: string
  readonly ahead: number
  readonly behind: number
  readonly style: TokenStyle
}

export const AGENT_TOKENS = ['state_icon', 'state_text', 'machine', 'workspace', 'tab', 'pane', 'agent', 'terminal_title', 'terminal_title_stripped'] as const
export const SPACE_TOKENS = ['state_icon', 'state_text', 'workspace', 'branch', 'git_status'] as const

function color(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/iu.exec(value)?.[1]
  if (hex === undefined) return undefined
  const full = hex.length === 3 ? [...hex].map((digit) => digit + digit).join('') : hex
  return rgbColor(Number.parseInt(full, 16))
}

function styleOf(raw: Record<string, unknown>): TokenStyle {
  const fg = color(raw['fg'])
  return {
    ...(fg === undefined ? {} : { fg }),
    ...(typeof raw['bold'] === 'boolean' ? { bold: raw['bold'] } : {}),
    ...(typeof raw['dim'] === 'boolean' ? { dim: raw['dim'] } : {})
  }
}

function ruleOf(raw: unknown): Rule | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  const fold = r['ignore_case'] === true
  const norm = (text: string): string => (fold ? text.toLowerCase() : text)
  let test: Rule['test'] | null = null
  if (typeof r['equals'] === 'string') {
    const expected = norm(r['equals'])
    test = (value) => norm(value) === expected
  } else if (typeof r['contains'] === 'string') {
    const expected = norm(r['contains'])
    test = (value) => norm(value).includes(expected)
  } else if (typeof r['starts_with'] === 'string') {
    const expected = norm(r['starts_with'])
    test = (value) => norm(value).startsWith(expected)
  } else if (typeof r['gt'] === 'number') {
    const threshold = r['gt']
    test = (_value, numeric) => (numeric() ?? Number.NaN) > threshold
  } else if (typeof r['lt'] === 'number') {
    const threshold = r['lt']
    test = (_value, numeric) => (numeric() ?? Number.NaN) < threshold
  }
  return test === null ? null : { test, style: styleOf(r), hide: r['hide'] === true }
}

/** The config's rows (`string` or `{ token, … }` per token) as tokens; anything malformed is skipped. */
export function configuredRows(raw: unknown): ConfiguredToken[][] {
  if (!Array.isArray(raw)) return []
  return raw.filter(Array.isArray).map((row: unknown[]) => row.flatMap((token): ConfiguredToken[] => {
    if (typeof token === 'string') return [{ name: token, style: {}, rules: [] }]
    if (typeof token !== 'object' || token === null) return []
    const t = token as Record<string, unknown>
    if (typeof t['token'] !== 'string') return []
    const rules = Array.isArray(t['rules']) ? t['rules'].map(ruleOf).filter((rule): rule is Rule => rule !== null) : []
    return [{ name: t['token'], style: styleOf(t), rules }]
  }))
}

/** herdr's `matching_style`: the first matching rule patches the base, or hides (null). */
function matchingStyle(token: ConfiguredToken, value: string): TokenStyle | null {
  let parsed: number | null | undefined
  const numeric = (): number | null => {
    if (parsed === undefined) {
      const number = value.trim().length === 0 ? Number.NaN : Number(value)
      parsed = Number.isFinite(number) ? number : null
    }
    return parsed
  }
  for (const rule of token.rules) {
    if (!rule.test(value, numeric)) continue
    if (rule.hide) return null
    return { ...token.style, ...rule.style }
  }
  return token.style
}

/**
 * herdr's `agent_rows` / `space_rows`: each configured token with its value, missing
 * ones dropped, empty rows dropped. `values` holds the text tokens by name (`$x` for a
 * custom one); `git` the ahead/behind for `git_status`.
 */
export function resolveRows(
  rows: readonly (readonly ConfiguredToken[])[],
  allowed: readonly string[],
  values: Readonly<Record<string, string | null | undefined>>,
  git: { readonly ahead: number; readonly behind: number } | null = null
): ResolvedToken[][] {
  const out: ResolvedToken[][] = []
  for (const row of rows) {
    const resolved: ResolvedToken[] = []
    for (const token of row) {
      const custom = token.name.startsWith('$')
      if (!custom && !allowed.includes(token.name)) continue
      if (token.name === 'state_icon') {
        resolved.push({ kind: 'state_icon', text: '', ahead: 0, behind: 0, style: token.style })
        continue
      }
      if (token.name === 'git_status') {
        if (git !== null && (git.ahead > 0 || git.behind > 0)) {
          resolved.push({ kind: 'git_status', text: '', ahead: git.ahead, behind: git.behind, style: token.style })
        }
        continue
      }
      const value = values[token.name]
      if (value === null || value === undefined) continue
      const style = matchingStyle(token, value)
      if (style === null) continue
      const kind: TokenKind = custom ? 'custom' : token.name === 'terminal_title_stripped' ? 'terminal_title' : token.name as TokenKind
      resolved.push({ kind, text: value, ahead: 0, behind: 0, style })
    }
    if (resolved.length > 0) out.push(resolved)
  }
  return out
}

/** herdr's `separator`. */
function separator(previous: ResolvedToken, current: ResolvedToken): string {
  return previous.kind === 'state_icon' || current.kind === 'git_status' ? ' ' : ' · '
}

/** The base styles herdr gives each kind of token, before the token's own style. */
export interface TokenStyles {
  readonly icon: { readonly glyph: string; readonly style: Style }
  readonly stateText: Style
  readonly workspace: Style
  readonly secondary: Style
  readonly custom: Style
  readonly separator: Style
  readonly ahead: Style
  readonly behind: Style
}

function patch(base: Style, style: TokenStyle): Style {
  let attrs = base.attrs
  if (style.bold === true) attrs |= ATTR_BOLD
  if (style.bold === false) attrs &= ~ATTR_BOLD
  if (style.dim === true) attrs |= ATTR_DIM
  if (style.dim === false) attrs &= ~ATTR_DIM
  return { ...base, fg: style.fg ?? base.fg, attrs }
}

/** herdr's `resolved_token_spans`: one row of tokens laid out in `maxWidth` cells. */
export function tokenSpans(tokens: readonly ResolvedToken[], styles: TokenStyles, maxWidth: number): { text: string; style: Style }[] {
  const gitWidth = (t: ResolvedToken): number =>
    (t.ahead > 0 ? stringWidth(`↑${t.ahead}`) : 0) + (t.behind > 0 ? stringWidth(`↓${t.behind}`) : 0) + (t.ahead > 0 && t.behind > 0 ? 1 : 0)
  const fixed = tokens.map((t) => (t.kind === 'state_icon' ? stringWidth(styles.icon.glyph) : t.kind === 'git_status' ? gitWidth(t) : 0))
  const flexible = tokens.map((t) => (t.kind === 'state_icon' || t.kind === 'git_status' ? 0 : stringWidth(t.text)))
  const minimum = (active: readonly boolean[]): number => {
    const shown = active.flatMap((on, index) => (on ? [index] : []))
    let total = shown.reduce((sum, index) => sum + (fixed[index] ?? 0) + ((flexible[index] ?? 0) > 0 ? 1 : 0), 0)
    for (let i = 1; i < shown.length; i += 1) total += stringWidth(separator(tokens[shown[i - 1] as number] as ResolvedToken, tokens[shown[i] as number] as ResolvedToken))
    return total
  }
  const active = tokens.map(() => true)
  if (minimum(active) > maxWidth) {
    flexible.forEach((width, index) => { if (width > 0) active[index] = false })
    for (let index = tokens.length - 1; index >= 0; index -= 1) {
      if ((flexible[index] ?? 0) === 0) continue
      active[index] = true
      if (minimum(active) > maxWidth) active[index] = false
    }
  }
  const visible = active.flatMap((on, index) => (on ? [index] : []))
  let separators = 0
  for (let i = 1; i < visible.length; i += 1) separators += stringWidth(separator(tokens[visible[i - 1] as number] as ResolvedToken, tokens[visible[i] as number] as ResolvedToken))
  const fixedWidth = visible.reduce((sum, index) => sum + (fixed[index] ?? 0), 0)
  const budgets: number[] = flexible.map((width, index) => (active[index] === true && width > 0 ? 1 : 0))
  let remaining = Math.max(0, maxWidth - separators - fixedWidth - budgets.reduce((a, b) => a + b, 0))
  while (remaining > 0) {
    let grew = false
    for (let index = 0; index < budgets.length && remaining > 0; index += 1) {
      const budget = budgets[index] as number
      if (budget > 0 && budget < (flexible[index] as number)) {
        budgets[index] = budget + 1
        remaining -= 1
        grew = true
      }
    }
    if (!grew) break
  }

  const spans: { text: string; style: Style }[] = []
  visible.forEach((index, position) => {
    const token = tokens[index] as ResolvedToken
    if (position > 0) spans.push({ text: separator(tokens[visible[position - 1] as number] as ResolvedToken, token), style: styles.separator })
    const budget = budgets[index] as number
    switch (token.kind) {
      case 'state_icon':
        spans.push({ text: styles.icon.glyph, style: patch(styles.icon.style, token.style) })
        return
      case 'git_status':
        if (token.ahead > 0) spans.push({ text: `↑${token.ahead}`, style: patch(styles.ahead, token.style) })
        if (token.ahead > 0 && token.behind > 0) spans.push({ text: ' ', style: styles.separator })
        if (token.behind > 0) spans.push({ text: `↓${token.behind}`, style: patch(styles.behind, token.style) })
        return
      case 'state_text':
        spans.push({ text: truncate(token.text, budget), style: patch(styles.stateText, token.style) })
        return
      case 'workspace':
        spans.push({ text: truncate(token.text, budget), style: patch(styles.workspace, token.style) })
        return
      case 'terminal_title':
      case 'custom':
        spans.push({ text: truncate(token.text, budget), style: patch(styles.custom, token.style) })
        return
      default:
        spans.push({ text: truncate(token.text, budget), style: patch(styles.secondary, token.style) })
    }
  })
  return spans
}

/** True when a config's rows are herdr's defaults, which the fixed renderer already draws. */
export function isDefaultRows(raw: unknown, defaults: unknown): boolean {
  return JSON.stringify(raw) === JSON.stringify(defaults)
}

/** herdr's activity glyphs a terminal title may lead with (`terminal/title.rs`). */
const ACTIVITY_GLYPHS = '·✢✳✶✻✽◐◓◑◒'

/** herdr's `stripped_terminal_title`: a leading spinner / activity glyph and its space removed. */
export function strippedTerminalTitle(title: string): string | null {
  const trimmed = title.trim()
  if (trimmed.length === 0) return null
  const first = [...trimmed][0] as string
  const after = trimmed.slice(first.length)
  const code = first.codePointAt(0) ?? 0
  const recognized = (code >= 0x2800 && code <= 0x28ff) || ACTIVITY_GLYPHS.includes(first)
  const stripped = recognized && (after.length === 0 || /^\s/u.test(after)) ? after.trim() : trimmed
  return stripped.length === 0 ? null : stripped
}
