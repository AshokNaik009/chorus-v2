/**
 * The config schema: defaults, merge, validation, and unknown-key reporting.
 *
 * ## Where the TOML parser is, and why it is not here
 *
 * PHASE-4 names this collision explicitly: `core` must have zero runtime dependencies,
 * and Node has no built-in TOML parser. The split it recommends is the one taken here —
 * `core` owns the *schema* and operates on a plain object, and `@leap-chorus/config-loader`
 * owns turning TOML text into that object, plus the file I/O and the search path.
 *
 * `config-loader` did not need a dependency either, in the end: it carries a TOML
 * parser written for this project (~400 lines, the subset a config file uses). So the
 * repository still has no third-party config dependency, and `core` still has none of
 * anything. See `packages/config-loader/src/toml.ts`.
 *
 * ## Validation
 *
 * `validateConfig` walks the schema against a parsed object and returns *both* a
 * merged, fully-populated config and a list of problems. It never throws: a config
 * with one bad key should start leap-chorus with that key at its default and a warning on
 * screen, not refuse to start. Unknown keys are reported by full dotted path, because
 * "unknown key" without the path is the single least useful diagnostic a config system
 * can emit.
 */

import { isCommandName } from './commands.js'
import { prefixChord, resolveKeymap } from './keymap.js'

// The keymap moved to `keymap.ts` in phase 16; `bindingEntries` is still read from here.
export { bindingEntries, type BindingEntry } from './keymap.js'

// ---------------------------------------------------------------------------
// The config itself
// ---------------------------------------------------------------------------

export interface GeneralConfig {
  /** The program a new pane runs. Empty means the user's login shell. */
  readonly shell: string
  /** Where a new workspace starts. Empty means the user's home directory. */
  readonly cwd: string
  /** Lines of scrollback each pane retains. */
  readonly scrollback: number
  /** Ask the host terminal for mouse reports. */
  readonly mouse: boolean
  /**
   * Highlight the sidebar row under the pointer.
   *
   * **On by default**, and the reason is feedback rather than decoration. A session
   * with one workspace and one pane has nothing a click can visibly change — clicking
   * the active pane focuses the pane that already had focus — so with no hover the UI
   * is indistinguishable from one where the mouse is broken. That is not a
   * hypothetical: it was the first thing a user hit.
   *
   * It costs DEC 1003, any-motion reporting, which fires per cell crossed. Measured
   * on this codebase: moving onto a new row repaints that row for 66 bytes, and
   * moving *within* a row costs nothing at all, because the handler compares the row
   * and returns early. That is cheap enough to be worth knowing your pointer works.
   */
  readonly mouseHover: boolean
  /** Rows a `pane.scroll-up` step moves, or 0 for one screen. */
  readonly scrollStep: number
}

/**
 * How a pane's border is drawn.
 *
 * `round` is the default and is what phase 12 changed: herdr's panes have rounded
 * corners and ours were square, which is one of the eight differences that made the
 * same program look like a different class of thing. `plain` is the square set this
 * shipped with for eleven phases, and `off` reclaims the two columns and two rows a
 * border costs.
 *
 * **`true` and `false` are still accepted in the config file**, and still mean exactly
 * what they meant: `pane-borders = true` is `plain` — the square corners that value has
 * always drawn — and `false` is `off`. Someone who wrote the boolean gets the borders
 * they had; someone who wrote nothing gets the new design.
 */
export type PaneBorderStyle = 'plain' | 'round' | 'off'

/**
 * herdr's `ui.pane_borders`: when a pane is framed at all.
 *
 * `auto` frames panes only when the tab is split, `always` also frames a lone pane, and
 * `off` never frames. Separate from {@link PaneBorderStyle}, which is *how* a frame is
 * drawn (our `ui.pane-borders`, phase 12): `pane-borders = "off"` and
 * `pane_borders = "off"` both turn frames off, and either wins.
 */
export type PaneBordersMode = 'auto' | 'always' | 'off'

/** One `ui.tab_bar_right` entry, herdr's `TabBarRightEntryConfig`. */
export type TabBarRightEntry =
  | { readonly type: 'zoom' }
  | { readonly type: 'hostname' }
  | { readonly type: 'datetime'; readonly format: string }
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'command'; readonly command: string; readonly intervalSeconds: number; readonly timeoutSeconds: number }

export interface UiConfig {
  readonly sidebar: boolean
  /** herdr's `ui.sidebar_width`; our `ui.sidebar-width` is its alias. */
  readonly sidebarWidth: number
  readonly sidebarMinWidth: number
  readonly sidebarMaxWidth: number
  readonly sidebarStartCollapsed: boolean
  /** `compact` collapses to the rail, `hidden` to nothing. */
  readonly sidebarCollapsedMode: 'compact' | 'hidden'
  readonly tabBar: boolean
  readonly statusBar: boolean
  readonly paneBorders: PaneBorderStyle
  readonly paneBordersMode: PaneBordersMode
  readonly paneOuterBorders: boolean
  readonly paneScrollbars: boolean
  readonly paneGaps: boolean
  readonly showAgentLabelsOnPaneBorders: boolean
  /**
   * How the split/close buttons on a pane's border are drawn.
   *
   * `icons` uses half-filled squares that show where the new pane lands — `◨` puts it
   * on the right, `⬓` below. Those are East Asian *Ambiguous* width, so a terminal in
   * a CJK locale may draw them two cells wide and shift every button's hit region one
   * column; `ascii` is the escape hatch for that, and `off` reclaims the border.
   */
  readonly paneButtons: 'icons' | 'ascii' | 'off'
  readonly copyOnSelect: boolean
  readonly hostCursor: 'auto' | 'native' | 'drawn'
  readonly rightClickPassthroughModifier: string
  readonly redrawOnFocusGained: boolean
  /** Lines per mouse wheel notch. `general.scroll-step`, when set, still wins. */
  readonly mouseScrollLines: number
  readonly confirmClose: boolean
  readonly promptNewTabName: boolean
  readonly promptNewWorkspaceName: boolean
  readonly hideTabBarWhenSingleTab: boolean
  readonly tabBarPosition: 'top' | 'bottom'
  readonly tabBarRight: readonly TabBarRightEntry[]
  readonly tabBarRightSeparator: string
  /** Template for the outer terminal's title; empty leaves it alone. */
  readonly windowTitle: string
  readonly agentPanelSort: 'spaces' | 'priority'
  readonly statusIndicators: 'dots' | 'symbols'
  /** herdr's legacy accent; applied only when not `cyan` and no `theme.custom.accent`. */
  readonly accent: string
  readonly mobileWidthThreshold: number
  /** `ui.sidebar.agents` / `ui.sidebar.spaces`, kept as parsed. */
  readonly sidebarRows: SidebarRowsConfig
}

/** herdr's sidebar token rows, drawn by the client's `sidebar-tokens.ts`. */
export interface SidebarRowsConfig {
  readonly agentsRowGap: number
  readonly agentsRows: unknown
  readonly agentsRowsByAgent: Readonly<Record<string, unknown>>
  readonly spacesRowGap: number
  readonly spacesRows: unknown
}

/**
 * Where the dock sits, what it draws with, and what it does on its own.
 *
 * herdr-sidebar's settings page, reduced to what a docked column in a multiplexer can
 * honour. Everything here is a *presentation* choice, which is why it lives in the
 * config file and never on the wire: a second client attached to the same session may
 * be a different width, on a different terminal, with a different font.
 */
export interface SidebarConfig {
  /**
   * Which side of the screen the dock takes.
   *
   * Left by default, as in VS Code and as the panel was hard-coded before. Right is not
   * cosmetic for everyone: a dock on the side your eye already rests on is the
   * difference between glancing at a file tree and turning your head to it.
   */
  readonly dock: 'left' | 'right'
  /**
   * Show the Explorer and Source Control as one scrolling column, or as two views.
   *
   * `separate` — the default and what phases 7-8 shipped — is the activity bar: three
   * views, one on screen at a time. `unified` stacks the tree and the changes list in
   * one view the way VS Code's Explorer stacks its sections, which is worth having when
   * the dock is tall and worth nothing when it is not.
   */
  readonly layout: 'separate' | 'unified'
  /**
   * The glyph set.
   *
   * **`ascii` is the default and stays there unless asked**, and the reason is not
   * aesthetic. Nerd Font glyphs live in the Private Use Area; `codePointWidth` measures
   * a Private Use code point as one column, and a terminal or font that draws it as two
   * shifts every column after it — taking the mouse hit regions with it. That is the
   * same failure `ui.pane-buttons = ascii` already exists to escape. `emoji` is
   * honestly two columns wide and is measured as two; `nerd` is the one that requires
   * the user to know their font.
   */
  readonly icons: 'ascii' | 'emoji' | 'nerd'
  /**
   * Show a one-line branch and sync summary in every view, not just Source Control.
   *
   * herdr-sidebar calls this its Git footer. The argument for it is that the two facts
   * worth knowing continuously — which branch, and whether you are behind — are the
   * ones you currently have to switch view to see.
   */
  readonly gitFooter: boolean
  /**
   * Follow the focused pane's directory, or stay where you put it.
   *
   * On by default, because following the pane is what makes the dock part of the
   * multiplexer rather than a second window. Off pins the dock to whatever root it had
   * when you turned it off, which is what you want while reading one repository and
   * working in another.
   */
  readonly followPane: boolean
  /** Open the dock on the view it was last showing, rather than the Explorer. */
  readonly rememberView: boolean
  /**
   * Preview a file in the dock on `⏎`, instead of opening `$PAGER` in a new pane.
   *
   * Off by default, deliberately. Three phases of this port have delegated reading to
   * tools the user already configured, and the embedded preview is for *glancing* — it
   * has no search, no syntax theme of the user's choosing, and thirty-four columns.
   * Turning it on is a statement that you want the glance.
   */
  readonly preview: boolean
  /**
   * Draft a commit message with the local `claude` CLI when `A` is pressed.
   *
   * Off by default and opt-in for one reason: it is the only thing in this project that
   * can send the contents of your working tree anywhere. With it off, `A` still drafts
   * — from the filenames, offline, exactly as `suggest.rs`'s own fallback does.
   */
  readonly aiCommit: boolean
  /**
   * What a click on a changed file opens it with.
   *
   * `auto` — the default — means *the editor this terminal belongs to, if it belongs to
   * one*. Running inside VS Code's integrated terminal (or Cursor's, or Windsurf's),
   * clicking a row in the changes list opens that file there, at its first changed
   * line. Running in a plain terminal it does nothing it did not already do: the click
   * selects, and `e` or `o` open what they always opened. Detection changes the
   * default, never the capability.
   *
   * `off` disables that entirely. Any other value is a **command name**, used always —
   * `code`, `cursor`, `subl`, `idea` — for somebody who wants the GUI editor from a
   * plain terminal too, or whose editor this cannot detect.
   *
   * Why a command and not a path: this is resolved on `PATH` in the *client's*
   * environment at the moment of the click, never cached and never sent to the daemon.
   * A daemon is long-lived and detached; the terminal a client is attached to is not
   * the one that started it, and the well-known way to get this wrong is to remember
   * an editor handle from a window that has since closed.
   */
  readonly openWith: string
}

export interface ThemeConfig {
  readonly focusBorder: number
  readonly idleBorder: number
  readonly paneTitle: number
  readonly statusFg: number
  readonly statusBg: number
  readonly sidebarFg: number
  readonly sidebarBg: number
  readonly sidebarActiveFg: number
  readonly sidebarActiveBg: number
  readonly tabActiveFg: number
  readonly tabActiveBg: number
  readonly tabIdleFg: number
  readonly tabIdleBg: number
  /**
   * Agent status colours.
   *
   * Colour is the *second* channel here, never the only one: the badge itself is a
   * glyph (`AGENT_STATUS_GLYPH`), so a monochrome terminal and a colour-blind reader
   * both still get the state. These make a blocked pane findable at a glance in a
   * sidebar of fifteen.
   */
  readonly agentIdle: number
  readonly agentWorking: number
  readonly agentBlocked: number
  readonly agentDone: number
}

/**
 * A theme name, or '' for "use the explicit colours below".
 *
 * Kept out of `ThemeConfig` because that interface is eleven colours and nothing else;
 * the name selects a *set* of them and is resolved before rendering. See
 * `resolveTheme`.
 */
export type ThemeName = string

/** herdr's `[[keys.command]]`: a key that runs a command (`CommandKeybindConfig`). */
export interface CustomCommandConfig {
  /** herdr's key notation, one or several; empty means it has no key (still invocable). */
  readonly key: readonly string[]
  readonly command: string
  /** `shell` runs detached, `pane` in a zoomed split, `popup` in herdr's floating popup, `plugin_action` a plugin action id. */
  readonly type: 'shell' | 'pane' | 'popup' | 'plugin_action'
  readonly description: string | null
  /** Popup size: cells, or a percentage string (`"80%"`). */
  readonly width: number | string | null
  readonly height: number | string | null
}

export interface KeysConfig {
  /** The key(s) that arm prefix bindings, as written: herdr's `ctrl+b` or our `C-b`. */
  readonly prefix: string | readonly string[]
  /**
   * `herdr` (default): herdr's keymap. `simple`: herdr's plus one-press shortcuts for
   * the modes (no prefix). `tmux`: herdr-ts's bindings before phase 16.
   */
  readonly preset: 'herdr' | 'simple' | 'tmux'
  /** Our `[keys.bindings]`: chord -> command, fired after the prefix; `""` unbinds. */
  readonly prefixBindings: Readonly<Record<string, string>>
  /** Our `[keys.direct-bindings]`: chord -> command, fired on its own. */
  readonly directBindings: Readonly<Record<string, string>>
  /** herdr's `keys.<action>` the user wrote, as written; `[]` means unbound. */
  readonly actions: Readonly<Record<string, readonly string[]>>
  /** herdr's legacy `[keys.indexed]` modifier combos. */
  readonly indexed: { readonly tabs: string; readonly workspaces: string; readonly agents: string }
  /** herdr's `[[keys.command]]`. */
  readonly commands: readonly CustomCommandConfig[]
  /** herdr's `keys.remote_image_paste` (excluded: remote). */
  readonly remoteImagePaste: string
}

/**
 * When to play a notification, and what to play.
 *
 * This was once the terminal bell alone, on the reasoning that a multiplexer has no
 * business acquiring an audio device when `\x07` is a noise every terminal already
 * knows how to make. In practice most terminals make no noise for it — VS Code's
 * integrated terminal ignores it by default — so the feature was silent for most users
 * with nothing to indicate why. herdr plays a real file through the platform's own
 * player and so do we; the bell remains the fallback where no player exists.
 *
 * herdr's `[ui.sound]` and our `[sound]` meet here: `ui.sound.enabled` gates both of
 * our per-transition switches, `ui.sound.done_path` / `request_path` are our
 * `sound.done-path` / `blocked-path`, and `ui.sound.path` is the fallback for both.
 */
export interface SoundConfig {
  /** herdr's `ui.sound.enabled`: no sound at all when false. */
  readonly enabled: boolean
  /** An agent finished its turn: went from working to idle, or exited. */
  readonly agentDone: boolean
  /** An agent is waiting on you. The one worth interrupting for. */
  readonly agentBlocked: boolean
  /** herdr's `ui.sound.path`: the file for both, unless one has its own. */
  readonly path: string
  /** An audio file to play instead of the bundled one. Empty means the bundled one. */
  readonly donePath: string
  readonly blockedPath: string
  /** herdr's `ui.sound.agents.<agent>`: `default`, `on` or `off`, by herdr's agent key. */
  readonly agents: Readonly<Record<string, 'default' | 'on' | 'off'>>
}

/** herdr's `[ui.toast]`. */
export interface ToastConfig {
  readonly delivery: 'off' | 'herdr' | 'terminal' | 'system'
  readonly delaySeconds: number
  readonly herdrPosition: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
  readonly clipboardEnabled: boolean
  readonly clipboardPosition: 'top-left' | 'top-center' | 'top-right' | 'bottom-left' | 'bottom-center' | 'bottom-right'
}

/** herdr's theme tokens, as `theme.custom` names them. */
export const THEME_TOKENS = [
  'accent', 'panel_bg', 'sidebar_bg', 'active_row_bg', 'selection_bg', 'surface0', 'surface1', 'surface_dim',
  'overlay0', 'overlay1', 'text', 'subtext0', 'mauve', 'green', 'yellow', 'red', 'blue', 'teal', 'peach'
] as const
export type ThemeToken = (typeof THEME_TOKENS)[number]
export type ThemeTokens = Readonly<Partial<Record<ThemeToken, string>>>

/** herdr's `[theme]` beyond `name`: appearance switching and token overrides. */
export interface ThemeSelectConfig {
  readonly autoSwitch: boolean
  /** Null means herdr's sibling of `theme.name` (`catppuccin` → `catppuccin-latte`). */
  readonly darkName: string | null
  readonly lightName: string | null
  readonly custom: ThemeTokens
  readonly customLight: ThemeTokens
  readonly customDark: ThemeTokens
}

export interface TerminalConfig {
  readonly shellMode: 'auto' | 'login' | 'non_login'
  /** `follow`, `home`, `current`, or a path (`~` expands). */
  readonly newCwd: string
  readonly kittyGraphics: boolean | null
}

export interface ServerConfig {
  readonly headlessCols: number
  readonly headlessRows: number
  readonly allowUnelevatedClients: boolean
}

/**
 * herdr's `[update]` background checks. herdr defaults both to true; here they are off
 * until asked for, because each is a recurring network request the user did not make:
 * the manifest check fetches herdr.dev's published detection rules (and a fetched rule
 * runs under a backtracking regex engine in the process that owns every PTY), and the
 * version check asks this project's release feed.
 */
export interface UpdateConfig {
  readonly versionCheck: boolean
  readonly manifestCheck: boolean
}

export interface SessionConfig {
  readonly resumeAgentsOnRestore: boolean
  readonly startupPerAgentDelayMs: number
}

export interface ExperimentalConfig {
  readonly allowNested: boolean
  readonly kittyGraphics: boolean | null
  readonly paneHistory: boolean
  readonly revealHiddenCursorForCjkIme: boolean
  readonly cjkImeAgents: readonly string[]
  readonly cjkImeCursorShape: 'block' | 'steady_block' | 'underline' | 'steady_underline' | 'bar' | 'steady_bar'
  readonly switchAsciiInputSourceInPrefix: boolean
}

export interface Config {
  /** A named theme, applied under any explicit `[theme]` colours. */
  readonly themeName: ThemeName
  /** herdr's `update.channel`, which `herdr channel show|set` read and write. */
  readonly updateChannel: 'stable' | 'preview'
  readonly sound: SoundConfig
  readonly general: GeneralConfig
  readonly ui: UiConfig
  readonly sidebar: SidebarConfig
  readonly theme: ThemeConfig
  readonly keys: KeysConfig
  /** herdr's top-level `onboarding`; null when unset. */
  readonly onboarding: boolean | null
  readonly themeSelect: ThemeSelectConfig
  readonly terminal: TerminalConfig
  readonly server: ServerConfig
  readonly update: UpdateConfig
  readonly toast: ToastConfig
  readonly session: SessionConfig
  /** herdr's `worktrees.directory`, unexpanded. */
  readonly worktreesDirectory: string
  /** herdr's `advanced.scrollback_limit_bytes`; null means `general.scrollback` lines rule. */
  readonly scrollbackLimitBytes: number | null
  readonly experimental: ExperimentalConfig
  readonly remoteManageSshConfig: boolean
}


/** herdr's `[ui.sound.agents]` keys, in its order. */
/** Our detected agent names that herdr spells differently as `ui.sound.agents` keys. */
export const SOUND_AGENT_ALIASES: Readonly<Record<string, string>> = {
  opencode: 'open_code',
  copilot: 'github_copilot',
  'qwen-code': 'qwen',
  qoder: 'qodercli',
  'letta-code': 'letta'
}

export const SOUND_AGENT_KEYS = [
  'pi', 'claude', 'codex', 'gemini', 'cursor', 'devin', 'agy', 'cline', 'open_code', 'github_copilot', 'kimi',
  'kiro', 'droid', 'amp', 'grok', 'hermes', 'kilo', 'qodercli', 'qwen', 'letta', 'maki', 'muse'
] as const

export const DEFAULT_CONFIG: Config = {
  themeName: '',
  updateChannel: 'stable',
  // Both on: the entire point of a status badge is to be noticed, and the two
  // transitions worth a noise are "your turn" and "it finished".
  sound: { enabled: true, agentDone: true, agentBlocked: true, path: '', donePath: '', blockedPath: '', agents: {} },
  general: { shell: '', cwd: '', scrollback: 5000, mouse: true, mouseHover: true, scrollStep: 0 },
  // `sidebar-width` is 30 because the strip is a design and not a list of names: 22
  // could not hold a workspace name, its branch and a two-line agent entry at the same
  // time, and every other problem phase 12 set out to fix was harder at 22 columns.
  // The dock's own minimum has been 34 since phase 7; 30 is the nearest number the
  // workspace strip can justify without taking a third of an 80-column screen.
  // (herdr's default is 26; ours stays 30 for that reason, inside herdr's 18..36.)
  ui: {
    sidebar: true,
    sidebarWidth: 30,
    sidebarMinWidth: 18,
    sidebarMaxWidth: 36,
    sidebarStartCollapsed: false,
    sidebarCollapsedMode: 'compact',
    tabBar: true,
    statusBar: true,
    paneBorders: 'round',
    // herdr's default is `auto` (a lone pane unframed). Ours stays `always`: the split
    // and close buttons live on the frame, and a lone pane has always been framed here.
    paneBordersMode: 'always',
    paneOuterBorders: true,
    paneScrollbars: true,
    paneGaps: true,
    showAgentLabelsOnPaneBorders: false,
    paneButtons: 'icons',
    copyOnSelect: true,
    hostCursor: 'auto',
    rightClickPassthroughModifier: '',
    redrawOnFocusGained: true,
    mouseScrollLines: 3,
    confirmClose: true,
    promptNewTabName: true,
    promptNewWorkspaceName: false,
    hideTabBarWhenSingleTab: false,
    tabBarPosition: 'top',
    tabBarRight: [],
    tabBarRightSeparator: ' ',
    windowTitle: '{hostname}: {workspace}',
    agentPanelSort: 'spaces',
    // herdr's default is `dots`, which it colours by state. herdr-ts colours the sidebar
    // dot by workspace hue, so the glyph's shape is what says the state: `symbols`.
    statusIndicators: 'symbols',
    accent: 'cyan',
    mobileWidthThreshold: 64,
    sidebarRows: {
      agentsRowGap: 0,
      agentsRows: [['state_icon', 'machine', 'workspace', 'tab'], ['agent']],
      agentsRowsByAgent: {},
      spacesRowGap: 0,
      spacesRows: [['state_icon', 'workspace'], ['branch', 'git_status']]
    }
  },
  // Every default here is the behaviour phases 7 and 8 already shipped, so a user who
  // never opens the dialog sees no change at all. `icons: 'ascii'` is the one that is a
  // decision rather than an inheritance; see `SidebarConfig`.
  sidebar: {
    dock: 'left',
    layout: 'separate',
    icons: 'ascii',
    gitFooter: false,
    followPane: true,
    rememberView: false,
    preview: false,
    aiCommit: false,
    openWith: 'auto'
  },
  theme: {
    focusBorder: 6,
    idleBorder: 8,
    paneTitle: 7,
    statusFg: 0,
    statusBg: 6,
    sidebarFg: 7,
    sidebarBg: -1,
    sidebarActiveFg: 0,
    sidebarActiveBg: 6,
    tabActiveFg: 0,
    tabActiveBg: 6,
    tabIdleFg: 7,
    tabIdleBg: -1,
    // Blocked is red because it is the one state that is waiting on the human.
    agentIdle: 8,
    agentWorking: 3,
    agentBlocked: 1,
    agentDone: 2
  },
  keys: {
    prefix: 'C-b',
    preset: 'herdr',
    prefixBindings: {},
    directBindings: {},
    actions: {},
    indexed: { tabs: '', workspaces: '', agents: '' },
    commands: [],
    remoteImagePaste: 'ctrl+v'
  },
  onboarding: null,
  themeSelect: { autoSwitch: false, darkName: null, lightName: null, custom: {}, customLight: {}, customDark: {} },
  terminal: { shellMode: 'auto', newCwd: 'follow', kittyGraphics: null },
  server: { headlessCols: 120, headlessRows: 40, allowUnelevatedClients: false },
  update: { versionCheck: false, manifestCheck: false },
  toast: { delivery: 'off', delaySeconds: 1, herdrPosition: 'bottom-right', clipboardEnabled: true, clipboardPosition: 'bottom-center' },
  session: { resumeAgentsOnRestore: true, startupPerAgentDelayMs: 100 },
  worktreesDirectory: '~/.herdr/worktrees',
  scrollbackLimitBytes: null,
  experimental: {
    allowNested: false,
    kittyGraphics: null,
    paneHistory: false,
    revealHiddenCursorForCjkIme: false,
    cjkImeAgents: [],
    cjkImeCursorShape: 'steady_block',
    switchAsciiInputSourceInPrefix: false
  },
  remoteManageSshConfig: true
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

type Scalar =
  | { readonly kind: 'boolean' }
  | { readonly kind: 'string' }
  /**
   * A string from a fixed set.
   *
   * `ui.pane-buttons` has been a bare `string` since phase 4, which means
   * `pane-buttons = "sideway"` validated cleanly and then fell through every branch of
   * the renderer to whatever the last `else` happened to be. The `[sidebar]` keys this
   * phase adds are all of that shape and all reachable from a dialog, so the set is
   * declared and the problem names the alternatives. `aliases` are other spellings
   * herdr accepts for a value (`agent_panel_sort = "workspaces"` is `"spaces"`).
   */
  | { readonly kind: 'enum'; readonly values: readonly string[]; readonly aliases?: Readonly<Record<string, string>> }
  /**
   * A named value that also still accepts the boolean it used to be.
   *
   * `ui.pane-borders` was a boolean for eleven phases and is now three named styles.
   * Rejecting `pane-borders = true` would break every config file that set it, and
   * silently mapping it to whatever the new default is would change what those files
   * render. So the two booleans keep their old meanings as explicit aliases, and the
   * problem list stays empty for a file that was correct yesterday. herdr's
   * `ui.pane_borders` does the same with its own values (`true` is `auto`).
   */
  | {
      readonly kind: 'flag-enum'
      readonly values: readonly string[]
      readonly whenTrue: string
      readonly whenFalse: string
    }
  | { readonly kind: 'integer'; readonly min?: number; readonly max?: number }
  /** `keys.prefix`: one key or a list, herdr's notation or ours. */
  | { readonly kind: 'prefix' }
  /** A herdr `keys.<action>`: one binding or a list; checked in full by `resolveKeymap`. */
  | { readonly kind: 'herdr-binding' }
  /** herdr's `[[keys.command]]`. */
  | { readonly kind: 'custom-commands' }
  /** A boolean that may be left unset (`null`). */
  | { readonly kind: 'optional-boolean' }
  /** A list of strings. */
  | { readonly kind: 'strings' }
  /** herdr's `ui.right_click_passthrough_modifier`. */
  | { readonly kind: 'modifier' }
  /** herdr's `ui.tab_bar_right`: a list of `{ type = … }` tables. */
  | { readonly kind: 'tab-bar-right' }
  /** herdr's sidebar token rows, kept as written after a shape check. */
  | { readonly kind: 'token-rows' }
  | { readonly kind: 'token-rows-map' }
  /** An open table of chord -> command, validated per entry rather than per key name. */
  | { readonly kind: 'bindings' }

interface FieldSpec {
  /** The dotted name: herdr's where herdr has the key, ours (kebab-case) where not. */
  readonly key: string
  readonly type: Scalar
  /** Where the value lands in `Config`. */
  readonly at: readonly string[]
  /** Other names that load into the same field: our earlier kebab-case keys, herdr's legacy names. */
  readonly aliases?: readonly string[]
  /**
   * Set when the key is validated and kept but nothing in herdr-ts acts on it yet, with
   * the reason (and the phase that gives it an effect). `scripts/herdr-parity.mjs`
   * counts a key as done only when this is absent.
   */
  readonly parsed?: string
  /** A conversion after validation (`pane-borders` writes two fields). */
  readonly apply?: (config: Record<string, unknown>, value: unknown) => void
}

const B: Scalar = { kind: 'boolean' }
const S: Scalar = { kind: 'string' }
const OB: Scalar = { kind: 'optional-boolean' }
const E = (values: readonly string[], aliases?: Readonly<Record<string, string>>): Scalar =>
  aliases === undefined ? { kind: 'enum', values } : { kind: 'enum', values, aliases }
const I = (min?: number, max?: number): Scalar => ({
  kind: 'integer',
  ...(min === undefined ? {} : { min }),
  ...(max === undefined ? {} : { max })
})
const COLOR_INDEX = I(-1, 255)
const f = (key: string, type: Scalar, at: readonly string[], options: Partial<Pick<FieldSpec, 'aliases' | 'parsed' | 'apply'>> = {}): FieldSpec => ({ key, type, at, ...options })

/** Lowercase herdr agent names `experimental.cjk_ime_agents` accepts. */
export const CJK_IME_AGENT_NAMES = [
  'pi', 'claude', 'codex', 'gemini', 'cursor', 'devin', 'cline', 'opencode', 'copilot', 'kimi', 'kiro', 'droid', 'amp',
  'grok', 'hermes', 'kilo', 'qodercli', 'qoder', 'qwen', 'qwen-code', 'letta', 'letta-code', 'maki'
] as const

const TOAST_HERDR_POSITIONS = ['top-left', 'top-right', 'bottom-left', 'bottom-right']
const TOAST_CLIPBOARD_POSITIONS = ['top-left', 'top-center', 'top-right', 'bottom-left', 'bottom-center', 'bottom-right']
const HB: Scalar = { kind: 'herdr-binding' }

/**
 * Every key, one per line (`scripts/herdr-parity.mjs` reads this table as text).
 *
 * herdr's names are the primary ones (PHASE-14 decision 2); our earlier kebab-case keys
 * load as aliases where they mean the same thing, and stay keys of their own where they
 * do not (`ui.pane-borders` is a glyph style, herdr's `ui.pane_borders` a framing rule).
 * Keys herdr has and herdr-ts excludes (Windows, kitty graphics, remote, mobile) are
 * accepted so a herdr config file loads without complaint, and marked `parsed`.
 */
const FIELDS: readonly FieldSpec[] = [
  // ---- herdr: top level, [server], [theme] -----------------------------------------
  f('onboarding', OB, ['onboarding'], { parsed: 'no first-run onboarding flow in herdr-ts' }),
  f('server.allow_unelevated_clients', B, ['server', 'allowUnelevatedClients'], { parsed: 'excluded: Windows' }),
  f('server.headless_cols', I(0, 65535), ['server', 'headlessCols']),
  f('server.headless_rows', I(0, 65535), ['server', 'headlessRows']),
  f('theme.name', S, ['themeName']),
  f('theme.auto_switch', B, ['themeSelect', 'autoSwitch']),
  f('theme.dark_name', S, ['themeSelect', 'darkName']),
  f('theme.light_name', S, ['themeSelect', 'lightName']),
  f('theme.custom.accent', S, ['themeSelect', 'custom', 'accent']),
  f('theme.custom.panel_bg', S, ['themeSelect', 'custom', 'panel_bg']),
  f('theme.custom.sidebar_bg', S, ['themeSelect', 'custom', 'sidebar_bg']),
  f('theme.custom.active_row_bg', S, ['themeSelect', 'custom', 'active_row_bg']),
  f('theme.custom.selection_bg', S, ['themeSelect', 'custom', 'selection_bg']),
  f('theme.custom.surface0', S, ['themeSelect', 'custom', 'surface0']),
  f('theme.custom.surface1', S, ['themeSelect', 'custom', 'surface1'], { parsed: 'no herdr-ts surface uses this token' }),
  f('theme.custom.surface_dim', S, ['themeSelect', 'custom', 'surface_dim'], { parsed: 'no herdr-ts surface uses this token' }),
  f('theme.custom.overlay0', S, ['themeSelect', 'custom', 'overlay0']),
  f('theme.custom.overlay1', S, ['themeSelect', 'custom', 'overlay1'], { parsed: 'no herdr-ts surface uses this token' }),
  f('theme.custom.text', S, ['themeSelect', 'custom', 'text']),
  f('theme.custom.subtext0', S, ['themeSelect', 'custom', 'subtext0']),
  f('theme.custom.mauve', S, ['themeSelect', 'custom', 'mauve'], { parsed: 'no herdr-ts surface uses this token' }),
  f('theme.custom.green', S, ['themeSelect', 'custom', 'green']),
  f('theme.custom.yellow', S, ['themeSelect', 'custom', 'yellow']),
  f('theme.custom.red', S, ['themeSelect', 'custom', 'red']),
  f('theme.custom.blue', S, ['themeSelect', 'custom', 'blue'], { parsed: 'no herdr-ts surface uses this token' }),
  f('theme.custom.teal', S, ['themeSelect', 'custom', 'teal'], { parsed: 'no herdr-ts surface uses this token' }),
  f('theme.custom.peach', S, ['themeSelect', 'custom', 'peach'], { parsed: 'no herdr-ts surface uses this token' }),
  f('theme.custom.light.accent', S, ['themeSelect', 'customLight', 'accent']),
  f('theme.custom.light.panel_bg', S, ['themeSelect', 'customLight', 'panel_bg']),
  f('theme.custom.light.sidebar_bg', S, ['themeSelect', 'customLight', 'sidebar_bg']),
  f('theme.custom.light.active_row_bg', S, ['themeSelect', 'customLight', 'active_row_bg']),
  f('theme.custom.light.selection_bg', S, ['themeSelect', 'customLight', 'selection_bg']),
  f('theme.custom.light.surface0', S, ['themeSelect', 'customLight', 'surface0']),
  f('theme.custom.light.surface1', S, ['themeSelect', 'customLight', 'surface1'], { parsed: 'no herdr-ts surface uses this token' }),
  f('theme.custom.light.surface_dim', S, ['themeSelect', 'customLight', 'surface_dim'], { parsed: 'no herdr-ts surface uses this token' }),
  f('theme.custom.light.overlay0', S, ['themeSelect', 'customLight', 'overlay0']),
  f('theme.custom.light.overlay1', S, ['themeSelect', 'customLight', 'overlay1'], { parsed: 'no herdr-ts surface uses this token' }),
  f('theme.custom.light.text', S, ['themeSelect', 'customLight', 'text']),
  f('theme.custom.light.subtext0', S, ['themeSelect', 'customLight', 'subtext0']),
  f('theme.custom.light.mauve', S, ['themeSelect', 'customLight', 'mauve'], { parsed: 'no herdr-ts surface uses this token' }),
  f('theme.custom.light.green', S, ['themeSelect', 'customLight', 'green']),
  f('theme.custom.light.yellow', S, ['themeSelect', 'customLight', 'yellow']),
  f('theme.custom.light.red', S, ['themeSelect', 'customLight', 'red']),
  f('theme.custom.light.blue', S, ['themeSelect', 'customLight', 'blue'], { parsed: 'no herdr-ts surface uses this token' }),
  f('theme.custom.light.teal', S, ['themeSelect', 'customLight', 'teal'], { parsed: 'no herdr-ts surface uses this token' }),
  f('theme.custom.light.peach', S, ['themeSelect', 'customLight', 'peach'], { parsed: 'no herdr-ts surface uses this token' }),
  f('theme.custom.dark.accent', S, ['themeSelect', 'customDark', 'accent']),
  f('theme.custom.dark.panel_bg', S, ['themeSelect', 'customDark', 'panel_bg']),
  f('theme.custom.dark.sidebar_bg', S, ['themeSelect', 'customDark', 'sidebar_bg']),
  f('theme.custom.dark.active_row_bg', S, ['themeSelect', 'customDark', 'active_row_bg']),
  f('theme.custom.dark.selection_bg', S, ['themeSelect', 'customDark', 'selection_bg']),
  f('theme.custom.dark.surface0', S, ['themeSelect', 'customDark', 'surface0']),
  f('theme.custom.dark.surface1', S, ['themeSelect', 'customDark', 'surface1'], { parsed: 'no herdr-ts surface uses this token' }),
  f('theme.custom.dark.surface_dim', S, ['themeSelect', 'customDark', 'surface_dim'], { parsed: 'no herdr-ts surface uses this token' }),
  f('theme.custom.dark.overlay0', S, ['themeSelect', 'customDark', 'overlay0']),
  f('theme.custom.dark.overlay1', S, ['themeSelect', 'customDark', 'overlay1'], { parsed: 'no herdr-ts surface uses this token' }),
  f('theme.custom.dark.text', S, ['themeSelect', 'customDark', 'text']),
  f('theme.custom.dark.subtext0', S, ['themeSelect', 'customDark', 'subtext0']),
  f('theme.custom.dark.mauve', S, ['themeSelect', 'customDark', 'mauve'], { parsed: 'no herdr-ts surface uses this token' }),
  f('theme.custom.dark.green', S, ['themeSelect', 'customDark', 'green']),
  f('theme.custom.dark.yellow', S, ['themeSelect', 'customDark', 'yellow']),
  f('theme.custom.dark.red', S, ['themeSelect', 'customDark', 'red']),
  f('theme.custom.dark.blue', S, ['themeSelect', 'customDark', 'blue'], { parsed: 'no herdr-ts surface uses this token' }),
  f('theme.custom.dark.teal', S, ['themeSelect', 'customDark', 'teal'], { parsed: 'no herdr-ts surface uses this token' }),
  f('theme.custom.dark.peach', S, ['themeSelect', 'customDark', 'peach'], { parsed: 'no herdr-ts surface uses this token' }),

  // ---- herdr: [terminal], [update] -------------------------------------------------
  f('terminal.default_shell', S, ['general', 'shell'], { aliases: ['general.shell'] }),
  f('terminal.shell_mode', E(['auto', 'login', 'non_login']), ['terminal', 'shellMode']),
  f('terminal.new_cwd', S, ['terminal', 'newCwd']),
  f('terminal.kitty_graphics', OB, ['terminal', 'kittyGraphics'], { parsed: 'excluded: kitty graphics' }),
  f('update.channel', E(['stable', 'preview']), ['updateChannel']),
  f('update.version_check', B, ['update', 'versionCheck'], { parsed: 'phase 21: no background version check' }),
  f('update.manifest_check', B, ['update', 'manifestCheck']),

  // ---- herdr: [ui] -------------------------------------------------------------------
  f('ui.sidebar_width', I(8, 80), ['ui', 'sidebarWidth'], { aliases: ['ui.sidebar-width'] }),
  f('ui.sidebar_min_width', I(0, 65535), ['ui', 'sidebarMinWidth']),
  f('ui.sidebar_max_width', I(0, 65535), ['ui', 'sidebarMaxWidth']),
  f('ui.sidebar_start_collapsed', B, ['ui', 'sidebarStartCollapsed']),
  f('ui.sidebar_collapsed_mode', E(['compact', 'hidden']), ['ui', 'sidebarCollapsedMode']),
  f('ui.mobile_width_threshold', I(0, 65535), ['ui', 'mobileWidthThreshold'], { parsed: 'excluded: mobile layout' }),
  f('ui.mouse_capture', B, ['general', 'mouse'], { aliases: ['general.mouse'] }),
  f('ui.copy_on_select', B, ['ui', 'copyOnSelect']),
  f('ui.host_cursor', E(['auto', 'native', 'drawn']), ['ui', 'hostCursor']),
  f('ui.right_click_passthrough_modifier', { kind: 'modifier' }, ['ui', 'rightClickPassthroughModifier'], { parsed: 'no pane right-click menu: right-click already reaches pane apps' }),
  f('ui.redraw_on_focus_gained', B, ['ui', 'redrawOnFocusGained']),
  f('ui.mouse_scroll_lines', I(1, 10_000), ['ui', 'mouseScrollLines']),
  f('ui.confirm_close', B, ['ui', 'confirmClose']),
  f('ui.prompt_new_tab_name', B, ['ui', 'promptNewTabName']),
  f('ui.prompt_new_workspace_name', B, ['ui', 'promptNewWorkspaceName']),
  f('ui.pane_borders', { kind: 'flag-enum', values: ['auto', 'always', 'off'], whenTrue: 'auto', whenFalse: 'off' }, ['ui', 'paneBordersMode']),
  f('ui.pane_outer_borders', B, ['ui', 'paneOuterBorders'], { parsed: 'only gates pane_borders = "always" on a lone pane; herdr-ts panes are separate frames with no shared outer edge' }),
  f('ui.pane_scrollbars', B, ['ui', 'paneScrollbars']),
  f('ui.pane_gaps', B, ['ui', 'paneGaps'], { parsed: 'panes are always separate frames in herdr-ts (no shared dividers)' }),
  f('ui.show_agent_labels_on_pane_borders', B, ['ui', 'showAgentLabelsOnPaneBorders']),
  f('ui.hide_tab_bar_when_single_tab', B, ['ui', 'hideTabBarWhenSingleTab']),
  f('ui.tab_bar_position', E(['top', 'bottom']), ['ui', 'tabBarPosition']),
  f('ui.tab_bar_right', { kind: 'tab-bar-right' }, ['ui', 'tabBarRight']),
  f('ui.tab_bar_right_separator', S, ['ui', 'tabBarRightSeparator']),
  f('ui.window_title', S, ['ui', 'windowTitle']),
  f('ui.agent_panel_sort', E(['spaces', 'priority'], { workspaces: 'spaces' }), ['ui', 'agentPanelSort']),
  f('ui.agent_panel_scope', E(['current', 'all']), [], { parsed: 'retired by herdr; accepted and ignored' }),
  f('ui.status_indicators', E(['dots', 'symbols']), ['ui', 'statusIndicators']),
  f('ui.sidebar.agents.row_gap', I(0, 65535), ['ui', 'sidebarRows', 'agentsRowGap']),
  f('ui.sidebar.agents.rows', { kind: 'token-rows' }, ['ui', 'sidebarRows', 'agentsRows']),
  f('ui.sidebar.agents.rows_by_agent', { kind: 'token-rows-map' }, ['ui', 'sidebarRows', 'agentsRowsByAgent']),
  f('ui.sidebar.spaces.row_gap', I(0, 65535), ['ui', 'sidebarRows', 'spacesRowGap']),
  f('ui.sidebar.spaces.rows', { kind: 'token-rows' }, ['ui', 'sidebarRows', 'spacesRows']),
  f('ui.accent', S, ['ui', 'accent']),

  // ---- herdr: [ui.toast], [ui.sound] -------------------------------------------------
  f('ui.toast.delivery', E(['off', 'herdr', 'terminal', 'system']), ['toast', 'delivery']),
  f('ui.toast.enabled', B, [], { apply: (config, value) => legacyToastEnabled(config, value) }),
  f('ui.toast.delay_seconds', I(0, 3600), ['toast', 'delaySeconds']),
  f('ui.toast.herdr.position', E(TOAST_HERDR_POSITIONS), ['toast', 'herdrPosition']),
  f('ui.toast.clipboard.enabled', B, ['toast', 'clipboardEnabled']),
  f('ui.toast.clipboard.position', E(TOAST_CLIPBOARD_POSITIONS), ['toast', 'clipboardPosition']),
  f('ui.sound.enabled', B, ['sound', 'enabled']),
  f('ui.sound.path', S, ['sound', 'path']),
  f('ui.sound.done_path', S, ['sound', 'donePath'], { aliases: ['sound.done-path'] }),
  f('ui.sound.request_path', S, ['sound', 'blockedPath'], { aliases: ['sound.blocked-path'] }),
  ...SOUND_AGENT_KEYS.map((agent) => f(`ui.sound.agents.${agent}`, E(['default', 'on', 'off']), ['sound', 'agents', agent])),

  // ---- herdr: [session], [worktrees], [remote], [advanced], [experimental] -----------
  f('session.resume_agents_on_restore', B, ['session', 'resumeAgentsOnRestore'], { parsed: 'phase 19: agents are not resumed on restore yet' }),
  f('session.startup_per_agent_delay_ms', I(0, 4_294_967_295), ['session', 'startupPerAgentDelayMs'], { parsed: 'phase 19: agents are not resumed on restore yet' }),
  f('worktrees.directory', S, ['worktreesDirectory']),
  f('remote.manage_ssh_config', B, ['remoteManageSshConfig'], { parsed: 'excluded: remote' }),
  f('advanced.scrollback_limit_bytes', I(0, Number.MAX_SAFE_INTEGER), ['scrollbackLimitBytes'], { aliases: ['advanced.scrollback_lines'] }),
  f('experimental.allow_nested', B, ['experimental', 'allowNested']),
  f('experimental.kitty_graphics', OB, ['experimental', 'kittyGraphics'], { parsed: 'excluded: kitty graphics' }),
  f('experimental.pane_history', B, ['experimental', 'paneHistory'], { parsed: 'phase 19: no session-history.json yet' }),
  f('experimental.reveal_hidden_cursor_for_cjk_ime', B, ['experimental', 'revealHiddenCursorForCjkIme']),
  f('experimental.cjk_ime_agents', { kind: 'strings' }, ['experimental', 'cjkImeAgents']),
  f('experimental.cjk_ime_cursor_shape', E(['block', 'steady_block', 'underline', 'steady_underline', 'bar', 'steady_bar']), ['experimental', 'cjkImeCursorShape']),
  f('experimental.switch_ascii_input_source_in_prefix', B, ['experimental', 'switchAsciiInputSourceInPrefix'], { parsed: 'needs the macOS input-source API; not ported' }),

  // ---- herdr-ts's own keys ------------------------------------------------------------
  f('general.cwd', S, ['general', 'cwd']),
  f('general.scrollback', I(0, 1_000_000), ['general', 'scrollback']),
  f('general.mouse-hover', B, ['general', 'mouseHover']),
  f('general.scroll-step', I(0, 10_000), ['general', 'scrollStep']),
  f('ui.sidebar', B, ['ui', 'sidebar']),
  f('ui.tab-bar', B, ['ui', 'tabBar']),
  f('ui.status-bar', B, ['ui', 'statusBar']),
  f('ui.pane-borders', { kind: 'flag-enum', values: ['plain', 'round', 'off'], whenTrue: 'plain', whenFalse: 'off' }, ['ui', 'paneBorders']),
  f('ui.pane-buttons', E(['icons', 'ascii', 'off']), ['ui', 'paneButtons']),
  f('sidebar.dock', E(['left', 'right']), ['sidebar', 'dock']),
  f('sidebar.layout', E(['separate', 'unified']), ['sidebar', 'layout']),
  f('sidebar.icons', E(['ascii', 'emoji', 'nerd']), ['sidebar', 'icons']),
  f('sidebar.git-footer', B, ['sidebar', 'gitFooter']),
  f('sidebar.follow-pane', B, ['sidebar', 'followPane']),
  f('sidebar.remember-view', B, ['sidebar', 'rememberView']),
  f('sidebar.preview', B, ['sidebar', 'preview']),
  f('sidebar.ai-commit', B, ['sidebar', 'aiCommit']),
  f('sidebar.open-with', S, ['sidebar', 'openWith']),
  f('theme.focus-border', COLOR_INDEX, ['theme', 'focusBorder']),
  f('theme.idle-border', COLOR_INDEX, ['theme', 'idleBorder']),
  f('theme.pane-title', COLOR_INDEX, ['theme', 'paneTitle']),
  f('theme.status-fg', COLOR_INDEX, ['theme', 'statusFg']),
  f('theme.status-bg', COLOR_INDEX, ['theme', 'statusBg']),
  f('theme.sidebar-fg', COLOR_INDEX, ['theme', 'sidebarFg']),
  f('theme.sidebar-bg', COLOR_INDEX, ['theme', 'sidebarBg']),
  f('theme.sidebar-active-fg', COLOR_INDEX, ['theme', 'sidebarActiveFg']),
  f('theme.sidebar-active-bg', COLOR_INDEX, ['theme', 'sidebarActiveBg']),
  f('theme.tab-active-fg', COLOR_INDEX, ['theme', 'tabActiveFg']),
  f('theme.tab-active-bg', COLOR_INDEX, ['theme', 'tabActiveBg']),
  f('theme.tab-idle-fg', COLOR_INDEX, ['theme', 'tabIdleFg']),
  f('theme.tab-idle-bg', COLOR_INDEX, ['theme', 'tabIdleBg']),
  f('theme.agent-idle', COLOR_INDEX, ['theme', 'agentIdle']),
  f('theme.agent-working', COLOR_INDEX, ['theme', 'agentWorking']),
  f('theme.agent-blocked', COLOR_INDEX, ['theme', 'agentBlocked']),
  f('theme.agent-done', COLOR_INDEX, ['theme', 'agentDone']),
  f('sound.agent-done', B, ['sound', 'agentDone']),
  f('sound.agent-blocked', B, ['sound', 'agentBlocked']),

  // ---- keys (the keymap: phase 16, second half) --------------------------------------
  f('keys.prefix', { kind: 'prefix' }, ['keys', 'prefix']),
  f('keys.preset', E(['herdr', 'simple', 'tmux']), ['keys', 'preset']),
  f('keys.bindings', { kind: 'bindings' }, ['keys', 'prefixBindings']),
  f('keys.direct-bindings', { kind: 'bindings' }, ['keys', 'directBindings']),
  f('keys.help', HB, ['keys', 'actions', 'help']),
  f('keys.settings', HB, ['keys', 'actions', 'settings']),
  f('keys.new_workspace', HB, ['keys', 'actions', 'new_workspace']),
  f('keys.new_worktree', HB, ['keys', 'actions', 'new_worktree']),
  f('keys.open_worktree', HB, ['keys', 'actions', 'open_worktree']),
  f('keys.remove_worktree', HB, ['keys', 'actions', 'remove_worktree']),
  f('keys.rename_workspace', HB, ['keys', 'actions', 'rename_workspace']),
  f('keys.close_workspace', HB, ['keys', 'actions', 'close_workspace']),
  f('keys.workspace_picker', HB, ['keys', 'actions', 'workspace_picker']),
  f('keys.goto', HB, ['keys', 'actions', 'goto']),
  f('keys.navigate_workspace_up', HB, ['keys', 'actions', 'navigate_workspace_up']),
  f('keys.navigate_workspace_down', HB, ['keys', 'actions', 'navigate_workspace_down']),
  f('keys.navigate_pane_left', HB, ['keys', 'actions', 'navigate_pane_left']),
  f('keys.navigate_pane_down', HB, ['keys', 'actions', 'navigate_pane_down']),
  f('keys.navigate_pane_up', HB, ['keys', 'actions', 'navigate_pane_up']),
  f('keys.navigate_pane_right', HB, ['keys', 'actions', 'navigate_pane_right']),
  f('keys.detach', HB, ['keys', 'actions', 'detach']),
  f('keys.reload_config', HB, ['keys', 'actions', 'reload_config']),
  f('keys.open_notification_target', HB, ['keys', 'actions', 'open_notification_target']),
  f('keys.previous_workspace', HB, ['keys', 'actions', 'previous_workspace']),
  f('keys.next_workspace', HB, ['keys', 'actions', 'next_workspace']),
  f('keys.previous_agent', HB, ['keys', 'actions', 'previous_agent']),
  f('keys.next_agent', HB, ['keys', 'actions', 'next_agent']),
  f('keys.focus_agent', HB, ['keys', 'actions', 'focus_agent']),
  f('keys.remote_image_paste', S, ['keys', 'remoteImagePaste'], { parsed: 'excluded: remote' }),
  f('keys.new_tab', HB, ['keys', 'actions', 'new_tab']),
  f('keys.rename_tab', HB, ['keys', 'actions', 'rename_tab']),
  f('keys.previous_tab', HB, ['keys', 'actions', 'previous_tab']),
  f('keys.next_tab', HB, ['keys', 'actions', 'next_tab']),
  f('keys.move_tab_previous', HB, ['keys', 'actions', 'move_tab_previous']),
  f('keys.move_tab_next', HB, ['keys', 'actions', 'move_tab_next']),
  f('keys.switch_tab', HB, ['keys', 'actions', 'switch_tab']),
  f('keys.switch_workspace', HB, ['keys', 'actions', 'switch_workspace']),
  f('keys.close_tab', HB, ['keys', 'actions', 'close_tab']),
  f('keys.rename_pane', HB, ['keys', 'actions', 'rename_pane']),
  f('keys.edit_scrollback', HB, ['keys', 'actions', 'edit_scrollback']),
  f('keys.clear_pane', HB, ['keys', 'actions', 'clear_pane']),
  f('keys.copy_mode', HB, ['keys', 'actions', 'copy_mode']),
  f('keys.focus_pane_left', HB, ['keys', 'actions', 'focus_pane_left']),
  f('keys.focus_pane_down', HB, ['keys', 'actions', 'focus_pane_down']),
  f('keys.focus_pane_up', HB, ['keys', 'actions', 'focus_pane_up']),
  f('keys.focus_pane_right', HB, ['keys', 'actions', 'focus_pane_right']),
  f('keys.swap_pane_left', HB, ['keys', 'actions', 'swap_pane_left']),
  f('keys.swap_pane_down', HB, ['keys', 'actions', 'swap_pane_down']),
  f('keys.swap_pane_up', HB, ['keys', 'actions', 'swap_pane_up']),
  f('keys.swap_pane_right', HB, ['keys', 'actions', 'swap_pane_right']),
  f('keys.cycle_pane_next', HB, ['keys', 'actions', 'cycle_pane_next']),
  f('keys.cycle_pane_previous', HB, ['keys', 'actions', 'cycle_pane_previous']),
  f('keys.last_pane', HB, ['keys', 'actions', 'last_pane']),
  f('keys.split_vertical', HB, ['keys', 'actions', 'split_vertical']),
  f('keys.split_horizontal', HB, ['keys', 'actions', 'split_horizontal']),
  f('keys.close_pane', HB, ['keys', 'actions', 'close_pane']),
  f('keys.zoom', HB, ['keys', 'actions', 'zoom'], { aliases: ['keys.fullscreen'] }),
  f('keys.resize_mode', HB, ['keys', 'actions', 'resize_mode']),
  f('keys.resize_pane_left', HB, ['keys', 'actions', 'resize_pane_left']),
  f('keys.resize_pane_down', HB, ['keys', 'actions', 'resize_pane_down']),
  f('keys.resize_pane_up', HB, ['keys', 'actions', 'resize_pane_up']),
  f('keys.resize_pane_right', HB, ['keys', 'actions', 'resize_pane_right']),
  f('keys.toggle_sidebar', HB, ['keys', 'actions', 'toggle_sidebar']),
  f('keys.indexed.tabs', S, ['keys', 'indexed', 'tabs']),
  f('keys.indexed.workspaces', S, ['keys', 'indexed', 'workspaces']),
  f('keys.indexed.agents', S, ['keys', 'indexed', 'agents']),
  f('keys.command', { kind: 'custom-commands' }, ['keys', 'commands'])
]

/** herdr's legacy `ui.toast.enabled`: used only when `delivery` is not written. */
function legacyToastEnabled(config: Record<string, unknown>, value: unknown): void {
  const toast = config['toast'] as Record<string, unknown>
  if (toast['__deliveryWritten'] === true) return
  toast['delivery'] = value === true ? 'herdr' : 'off'
}

/** Top-level tables herdr knows (its `KNOWN_TOP_LEVEL_CONFIG_KEYS`) plus ours. */
const KNOWN_SECTIONS = new Set([
  'advanced', 'experimental', 'keys', 'onboarding', 'remote', 'server', 'session', 'terminal', 'theme', 'ui', 'update',
  'worktrees', 'general', 'sidebar', 'sound'
])

const FIELD_BY_PATH = new Map<string, FieldSpec>()
for (const field of FIELDS) {
  FIELD_BY_PATH.set(field.key, field)
  for (const alias of field.aliases ?? []) FIELD_BY_PATH.set(alias, field)
}
/** Every proper prefix of a key: the tables a document may open on the way to one. */
const TABLE_PATHS = new Set<string>()
for (const path of FIELD_BY_PATH.keys()) {
  const parts = path.split('.')
  for (let i = 1; i < parts.length; i += 1) TABLE_PATHS.add(parts.slice(0, i).join('.'))
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export type ConfigProblemKind =
  | 'unknown-key'
  | 'wrong-type'
  | 'out-of-range'
  | 'unknown-command'
  | 'bad-chord'
  /** A string key whose value is not one of the ones it accepts. */
  | 'bad-value'
  /** A value that loads, but that herdr warns about (an unknown theme name, min > max). */
  | 'warning'

export interface ConfigProblem {
  readonly kind: ConfigProblemKind
  /** Dotted path, as the user would write it: `ui.sidebar-width`. */
  readonly path: string
  readonly message: string
}

export interface ValidatedConfig {
  readonly config: Config
  readonly problems: readonly ConfigProblem[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * A chord is validated shallowly here: `core` cannot import the input package's
 * `parseChord` without taking a dependency, and the input package cannot move here
 * without bringing its whole key model. So this checks the shape — modifier prefixes
 * and a non-empty base — and the client's `parseChord` has the final word. A chord that
 * passes here and fails there is reported at bind time.
 */
export function looksLikeChord(text: string): boolean {
  if (text.length === 0) return false
  const parts = text.split('-')
  if (parts.length > 1 && parts[parts.length - 1] === '') {
    // `C--` is Ctrl+minus: the base is the separator itself.
    parts.pop()
    parts.pop()
  } else {
    parts.pop()
  }
  return parts.every((part) => ['C', 'A', 'M', 'S', 'D'].includes(part.toUpperCase()))
}

/** herdr's `format_config_key_path`: bare segments, or a TOML string for odd ones. */
function formatKeyPath(path: string, segment: string): string {
  const shown = /^[A-Za-z0-9_-]+$/.test(segment) ? segment : JSON.stringify(segment)
  return path.length === 0 ? shown : `${path}.${shown}`
}

/**
 * Validate a parsed document into a full config plus everything wrong with it.
 *
 * herdr refuses a whole file (startup) or a whole section (reload) on one bad value;
 * this keeps every good key and reports each bad one, so a typo in `[ui]` does not
 * also cost the user their theme. Unknown keys and sections get herdr's messages.
 */
export function validateConfig(input: unknown): ValidatedConfig {
  const problems: ConfigProblem[] = []
  const config = structuredCopy(DEFAULT_CONFIG) as unknown as Record<string, unknown>

  if (input === undefined || input === null) return { config: config as unknown as Config, problems }
  if (!isRecord(input)) {
    problems.push({ kind: 'wrong-type', path: '', message: 'config must be a table' })
    return { config: config as unknown as Config, problems }
  }

  // `ui.toast.enabled` defers to `delivery` whatever order they appear in.
  const toastInput = isRecord(input['ui']) && isRecord(input['ui']['toast']) ? input['ui']['toast'] : null
  if (toastInput !== null && 'delivery' in toastInput) (config['toast'] as Record<string, unknown>)['__deliveryWritten'] = true

  walk(config, input, '', problems)
  delete (config['toast'] as Record<string, unknown>)['__deliveryWritten']
  problems.push(...configDiagnostics(config as unknown as Config))
  problems.push(...resolveKeymap(config as unknown as Config).problems)
  return { config: config as unknown as Config, problems }
}

function walk(config: Record<string, unknown>, table: Record<string, unknown>, prefix: string, problems: ConfigProblem[]): void {
  for (const [key, value] of Object.entries(table)) {
    const path = prefix.length === 0 ? key : `${prefix}.${key}`
    const shown = formatKeyPath(prefix, key)
    const field = FIELD_BY_PATH.get(path)
    // `ui.sidebar` is our boolean and herdr's table: the value decides which.
    if (TABLE_PATHS.has(path) && (isRecord(value) || field === undefined)) {
      if (!isRecord(value)) {
        problems.push({ kind: 'wrong-type', path, message: `[${path}] must be a table` })
        continue
      }
      if (prefix.length === 0 && !KNOWN_SECTIONS.has(key)) {
        problems.push({ kind: 'unknown-key', path, message: `unknown config section [${key}]; ignoring section` })
        continue
      }
      walk(config, value, path, problems)
      continue
    }
    if (field !== undefined) {
      applyField(config, path, field, value, problems)
      continue
    }
    if (prefix.length === 0 && (isRecord(value) || (Array.isArray(value) && value.length > 0 && value.every(isRecord)))) {
      const header = isRecord(value) ? `[${key}]` : `[[${key}]]`
      const hint = key === 'toast' ? '; did you mean [ui.toast]?' : ''
      problems.push({ kind: 'unknown-key', path, message: `unknown config section ${header}${hint}; ignoring section` })
      continue
    }
    problems.push({ kind: 'unknown-key', path, message: `unknown config key ${shown}; ignoring key` })
  }
}

/** Assign `value` at `at` inside the config, creating nothing: every table exists already. */
function assign(config: Record<string, unknown>, at: readonly string[], value: unknown): void {
  if (at.length === 0) return
  let table = config
  for (const segment of at.slice(0, -1)) table = table[segment] as Record<string, unknown>
  table[at[at.length - 1] as string] = value
}

function readAt(config: Record<string, unknown>, at: readonly string[]): unknown {
  let value: unknown = config
  for (const segment of at) value = (value as Record<string, unknown>)[segment]
  return value
}

function applyField(
  config: Record<string, unknown>,
  path: string,
  field: FieldSpec,
  raw: unknown,
  problems: ConfigProblem[]
): void {
  const value = coerce(config, path, field, raw, problems)
  if (value === undefined) return
  if (field.apply !== undefined) field.apply(config, value)
  else assign(config, field.at, value)
}

/** The validated value, or undefined after recording why there is none. */
function coerce(config: Record<string, unknown>, path: string, field: FieldSpec, raw: unknown, problems: ConfigProblem[]): unknown {
  const type = field.type
  switch (type.kind) {
    case 'bindings':
      return bindingsValue(readAt(config, field.at) as Record<string, string>, path, raw, problems)
    case 'boolean':
      if (typeof raw !== 'boolean') return fail(problems, 'wrong-type', path, `\`${path}\` must be true or false`)
      return raw
    case 'optional-boolean':
      if (typeof raw !== 'boolean') return fail(problems, 'wrong-type', path, `\`${path}\` must be true or false`)
      return raw
    case 'string':
      if (typeof raw !== 'string') return fail(problems, 'wrong-type', path, `\`${path}\` must be a string`)
      return raw
    case 'flag-enum':
      if (typeof raw === 'boolean') return raw ? type.whenTrue : type.whenFalse
      if (typeof raw !== 'string' || !type.values.includes(raw)) {
        return fail(
          problems,
          typeof raw === 'string' ? 'bad-value' : 'wrong-type',
          path,
          `\`${path}\` must be true, false, or one of ${type.values.map((value) => `"${value}"`).join(', ')}`
        )
      }
      return raw
    case 'enum': {
      if (typeof raw !== 'string') return fail(problems, 'wrong-type', path, `\`${path}\` must be a string`)
      const value = type.aliases?.[raw] ?? raw
      if (!type.values.includes(value)) {
        // The alternatives, not just the rejection: a config key with three legal
        // values should never make somebody go and find the documentation.
        return fail(problems, 'bad-value', path, `\`${path}\` must be one of ${type.values.map((entry) => `"${entry}"`).join(', ')}, got "${raw}"`)
      }
      return value
    }
    case 'prefix': {
      const values = typeof raw === 'string' ? [raw] : Array.isArray(raw) && raw.every((entry) => typeof entry === 'string') ? (raw as string[]) : null
      if (values === null) return fail(problems, 'wrong-type', path, `\`${path}\` must be a key or a list of keys`)
      // herdr's `parse_prefix_keys`: unreadable entries are dropped; none left keeps ctrl+b.
      const readable = values.filter((value) => {
        if (prefixChord(value.trim()) !== null) return true
        problems.push({ kind: 'bad-chord', path, message: `invalid keybinding: keys.prefix = ${JSON.stringify(value)}; ignoring prefix` })
        return false
      })
      if (readable.length === 0) return fail(problems, 'bad-chord', path, 'invalid keybinding: keys.prefix; using fallback ctrl+b')
      return typeof raw === 'string' ? raw : readable
    }
    case 'herdr-binding':
      if (typeof raw === 'string') return raw.trim().length === 0 ? [] : [raw]
      if (Array.isArray(raw) && raw.every((entry) => typeof entry === 'string')) return (raw as string[]).filter((entry) => entry.trim().length > 0)
      return fail(problems, 'wrong-type', path, `\`${path}\` must be a key binding or a list of them`)
    case 'custom-commands':
      return customCommandsValue(path, raw, problems)
    case 'integer': {
      if (typeof raw !== 'number' || !Number.isFinite(raw)) return fail(problems, 'wrong-type', path, `\`${path}\` must be a number`)
      const value = Math.trunc(raw)
      const min = type.min ?? Number.NEGATIVE_INFINITY
      const max = type.max ?? Number.POSITIVE_INFINITY
      if (value < min || value > max) return fail(problems, 'out-of-range', path, `\`${path}\` must be between ${min} and ${max}, got ${value}`)
      return value
    }
    case 'strings':
      if (!Array.isArray(raw) || !raw.every((entry) => typeof entry === 'string')) {
        return fail(problems, 'wrong-type', path, `\`${path}\` must be a list of strings`)
      }
      return [...raw]
    case 'modifier':
      if (typeof raw !== 'string' || parseRightClickModifier(raw) === undefined) {
        return fail(
          problems,
          'bad-value',
          path,
          'right_click_passthrough_modifier must be empty, off, none, disabled, ctrl/control, alt/option, cmd/command/super, meta, hyper, or a + separated combination without shift'
        )
      }
      return raw
    case 'tab-bar-right':
      return tabBarRightValue(path, raw, problems)
    case 'token-rows':
      if (!Array.isArray(raw) || !raw.every((row) => Array.isArray(row) && row.every((token) => typeof token === 'string' || isRecord(token)))) {
        return fail(problems, 'wrong-type', path, `\`${path}\` must be a list of token rows`)
      }
      if (raw.length > 16 || raw.some((row) => (row as unknown[]).length > 16)) {
        return fail(problems, 'out-of-range', path, `\`${path}\` allows at most 16 rows and 16 tokens per row`)
      }
      {
        const bad = unknownSidebarToken(path, raw as unknown[][])
        if (bad !== null) return fail(problems, 'bad-value', path, bad)
      }
      return raw
    case 'token-rows-map':
      if (!isRecord(raw)) return fail(problems, 'wrong-type', path, `\`${path}\` must be a table of token rows`)
      for (const [agent, rows] of Object.entries(raw)) {
        if (!Array.isArray(rows) || !rows.every(Array.isArray)) return fail(problems, 'wrong-type', path, `\`${path}.${agent}\` must be a list of token rows`)
        const bad = unknownSidebarToken(path, rows as unknown[][])
        if (bad !== null) return fail(problems, 'bad-value', path, bad)
      }
      return { ...raw }
  }
}

/**
 * herdr's `parse_sidebar_token`: a built-in name for that list, or `$name` (1–32 of
 * `[A-Za-z0-9_-]`). The message is herdr's. Returns null when every token is known.
 */
function unknownSidebarToken(path: string, rows: readonly unknown[][]): string | null {
  const builtins = path.includes('.agents.')
    ? ['state_icon', 'state_text', 'machine', 'workspace', 'tab', 'pane', 'agent', 'terminal_title', 'terminal_title_stripped']
    : ['state_icon', 'state_text', 'workspace', 'branch', 'git_status']
  for (const row of rows) {
    for (const token of row) {
      const name = typeof token === 'string' ? token : isRecord(token) && typeof token['token'] === 'string' ? token['token'] : null
      if (name === null) return `sidebar tokens are a name or a { token = … } table`
      if (builtins.includes(name)) continue
      if (!name.startsWith('$')) return `unknown sidebar token \`${name}\`; custom tokens must start with \`$\``
      if (!/^\$[A-Za-z0-9_-]{1,32}$/u.test(name)) return `invalid custom sidebar token \`${name}\``
    }
  }
  return null
}

function fail(problems: ConfigProblem[], kind: ConfigProblemKind, path: string, message: string): undefined {
  problems.push({ kind, path, message })
  return undefined
}

/**
 * herdr's modifier grammar: empty/off/none/disabled, or `+`-joined modifiers without
 * shift. Returns the modifier names, `[]` for disabled, or undefined when invalid.
 */
export function parseRightClickModifier(value: string): string[] | undefined {
  const trimmed = value.trim().toLowerCase()
  if (trimmed === '' || trimmed === 'off' || trimmed === 'none' || trimmed === 'disabled') return []
  const out: string[] = []
  for (const token of trimmed.split('+')) {
    const name = token.trim()
    const canonical =
      name === 'ctrl' || name === 'control' ? 'ctrl'
        : name === 'alt' || name === 'option' ? 'alt'
          : name === 'cmd' || name === 'command' || name === 'super' ? 'super'
            : name === 'meta' ? 'meta'
              : name === 'hyper' ? 'hyper'
                : null
    if (canonical === null) return undefined
    out.push(canonical)
  }
  return out
}

const MAX_TAB_BAR_RIGHT_ENTRIES = 16

/** herdr's `TabBarRightEntryConfig` list, with `tab_bar_right_diagnostics` hiding bad entries. */
function tabBarRightValue(path: string, raw: unknown, problems: ConfigProblem[]): TabBarRightEntry[] | undefined {
  if (!Array.isArray(raw)) return fail(problems, 'wrong-type', path, `\`${path}\` must be a list of { type = … } tables`)
  if (raw.length > MAX_TAB_BAR_RIGHT_ENTRIES) {
    problems.push({ kind: 'warning', path, message: `ui.tab_bar_right may contain at most ${MAX_TAB_BAR_RIGHT_ENTRIES} entries; ignoring extras` })
  }
  const out: TabBarRightEntry[] = []
  raw.slice(0, MAX_TAB_BAR_RIGHT_ENTRIES).forEach((entry, index) => {
    const where = `ui.tab_bar_right[${index}]`
    const hide = (why: string): void => {
      problems.push({ kind: 'bad-value', path: where, message: `${where} ${why}; hiding entry` })
    }
    if (!isRecord(entry) || typeof entry['type'] !== 'string') return hide('must be a table with a `type`')
    const allowed: Record<string, readonly string[]> = {
      zoom: ['type'],
      hostname: ['type'],
      datetime: ['type', 'format'],
      text: ['type', 'text'],
      command: ['type', 'command', 'interval_seconds', 'timeout_seconds']
    }
    const fields = allowed[entry['type']]
    if (fields === undefined) return hide(`has unknown type "${entry['type']}"`)
    const extra = Object.keys(entry).find((key) => !fields.includes(key))
    if (extra !== undefined) return hide(`has unknown field \`${extra}\``)
    switch (entry['type']) {
      case 'zoom':
      case 'hostname':
        out.push({ type: entry['type'] })
        return
      case 'text':
        if (typeof entry['text'] !== 'string') return hide('text must be a string')
        out.push({ type: 'text', text: entry['text'] })
        return
      case 'datetime': {
        const format = entry['format'] ?? '%H:%M'
        if (typeof format !== 'string') return hide('datetime format must be a string')
        if (format.length === 0) return hide('datetime format is empty')
        const bad = invalidStrftime(format)
        if (bad !== null) return hide(`has ${bad}`)
        out.push({ type: 'datetime', format })
        return
      }
      case 'command': {
        const command = entry['command']
        const interval = entry['interval_seconds'] ?? 5
        const timeout = entry['timeout_seconds'] ?? 2
        if (typeof command !== 'string') return hide('command must be a string')
        if (typeof interval !== 'number' || typeof timeout !== 'number') return hide('interval_seconds and timeout_seconds must be numbers')
        let ok = true
        if (command.trim().length === 0) { hide('command is empty'); ok = false }
        if (interval < 1) { hide('interval_seconds must be at least 1'); ok = false }
        if (interval > 31_536_000) { hide('interval_seconds may be at most 31536000'); ok = false }
        if (timeout < 1) { hide('timeout_seconds must be at least 1'); ok = false }
        if (timeout > 3600) { hide('timeout_seconds may be at most 3600'); ok = false }
        if (ok) out.push({ type: 'command', command, intervalSeconds: Math.trunc(interval), timeoutSeconds: Math.trunc(timeout) })
        return
      }
    }
  })
  return out
}

/** The strftime conversions `ui.tab_bar_right` datetime entries can use (`formatStrftime`). */
export const STRFTIME_CONVERSIONS = 'aAbBdeHIjklmMpPSyYZ%'

/** null when every `%x` in the format is one `formatStrftime` knows. */
function invalidStrftime(format: string): string | null {
  for (let i = 0; i < format.length; i += 1) {
    if (format[i] !== '%') continue
    const next = format[i + 1]
    if (next === undefined) return 'invalid datetime format: trailing %'
    if (!STRFTIME_CONVERSIONS.includes(next)) return `unsupported datetime format: %${next}`
    i += 1
  }
  return null
}

function bindingsValue(
  current: Record<string, string>,
  path: string,
  raw: unknown,
  problems: ConfigProblem[]
): Record<string, string> | undefined {
  if (!isRecord(raw)) return fail(problems, 'wrong-type', path, `\`${path}\` must be a table of chord = command`)
  // A user's bindings table *replaces* nothing and *adds* to the preset's, so a config
  // that binds one extra key keeps the rest. Unbinding is `chord = ""`, kept as written:
  // `resolveKeymap` holds the chord against the preset's default.
  const merged: Record<string, string> = { ...current }
  for (const [chord, command] of Object.entries(raw)) {
    const entryPath = `${path}."${chord}"`
    if (typeof command !== 'string') {
      problems.push({ kind: 'wrong-type', path: entryPath, message: `binding for \`${chord}\` must be a string` })
      continue
    }
    if (!looksLikeChord(chord)) {
      problems.push({ kind: 'bad-chord', path: entryPath, message: `\`${chord}\` is not a readable chord` })
      continue
    }
    if (command.length === 0) {
      merged[chord] = ''
      continue
    }
    if (!isCommandName(command)) {
      problems.push({ kind: 'unknown-command', path: entryPath, message: `no command named \`${command}\`` })
      continue
    }
    merged[chord] = command
  }
  return merged
}

/** herdr's `CommandKeybindConfig` fields. */
const CUSTOM_COMMAND_FIELDS = ['key', 'command', 'type', 'description', 'width', 'height']
const CUSTOM_COMMAND_TYPES = ['shell', 'pane', 'popup', 'plugin_action'] as const

/** herdr's `PopupSize`: cells (a number), or a percentage string 1%..100%. */
function popupSizeValue(raw: unknown): number | string | null | { error: string } {
  if (raw === undefined || raw === null) return null
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 65535) return raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed.endsWith('%')) return { error: 'string sizes must be percentages like 80%; use a number for cells' }
    const percent = Number(trimmed.slice(0, -1))
    if (!Number.isInteger(percent)) return { error: 'must be a number of cells or a percentage like 80%' }
    if (percent < 1 || percent > 100) return { error: 'percentage must be between 1% and 100%' }
    return trimmed
  }
  return { error: 'must be a number of cells or a percentage like 80%' }
}

/** herdr's `[[keys.command]]` entries, each checked field by field. */
function customCommandsValue(path: string, raw: unknown, problems: ConfigProblem[]): CustomCommandConfig[] | undefined {
  if (!Array.isArray(raw) || !raw.every(isRecord)) return fail(problems, 'wrong-type', path, `\`${path}\` must be an array of tables ([[keys.command]])`)
  const out: CustomCommandConfig[] = []
  raw.forEach((entry, index) => {
    const at = `${path}.${index}`
    for (const key of Object.keys(entry)) {
      if (!CUSTOM_COMMAND_FIELDS.includes(key)) problems.push({ kind: 'unknown-key', path: `${at}.${key}`, message: `unknown config key ${at}.${key}; ignoring key` })
    }
    const keyRaw = entry['key']
    const key = keyRaw === undefined ? [] : typeof keyRaw === 'string' ? [keyRaw] : Array.isArray(keyRaw) && keyRaw.every((value) => typeof value === 'string') ? (keyRaw as string[]) : null
    if (key === null) {
      problems.push({ kind: 'wrong-type', path: `${at}.key`, message: `\`${at}.key\` must be a key binding or a list of them` })
      return
    }
    const command = entry['command'] ?? ''
    if (typeof command !== 'string') {
      problems.push({ kind: 'wrong-type', path: `${at}.command`, message: `\`${at}.command\` must be a string` })
      return
    }
    const type = entry['type'] ?? 'shell'
    if (typeof type !== 'string' || !(CUSTOM_COMMAND_TYPES as readonly string[]).includes(type)) {
      problems.push({ kind: 'bad-value', path: `${at}.type`, message: `\`${at}.type\` must be one of ${CUSTOM_COMMAND_TYPES.map((value) => `"${value}"`).join(', ')}` })
      return
    }
    const description = entry['description'] ?? null
    if (description !== null && typeof description !== 'string') {
      problems.push({ kind: 'wrong-type', path: `${at}.description`, message: `\`${at}.description\` must be a string` })
      return
    }
    const width = popupSizeValue(entry['width'])
    const height = popupSizeValue(entry['height'])
    for (const [name, size] of [['width', width], ['height', height]] as const) {
      if (size !== null && typeof size === 'object') {
        problems.push({ kind: 'bad-value', path: `${at}.${name}`, message: `${at}.${name} ${size.error}` })
        return
      }
    }
    out.push({
      key: key.filter((value) => value.trim().length > 0),
      command,
      type: type as CustomCommandConfig['type'],
      description,
      width: width as number | string | null,
      height: height as number | string | null
    })
  })
  return out
}

/** herdr's theme names and their aliases (`canonical_theme_name`). */
export function canonicalThemeName(name: string): string | null {
  const normalized = name.toLowerCase().replace(/[ _]/g, '-')
  const aliases: Readonly<Record<string, string>> = {
    catppuccin: 'catppuccin',
    'catppuccin-mocha': 'catppuccin',
    'catppuccin-latte': 'catppuccin-latte',
    latte: 'catppuccin-latte',
    light: 'catppuccin-latte',
    terminal: 'terminal',
    'tokyo-night': 'tokyo-night',
    tokyonight: 'tokyo-night',
    'tokyo-night-day': 'tokyo-night-day',
    'tokyo-day': 'tokyo-night-day',
    'tokyonight-day': 'tokyo-night-day',
    dracula: 'dracula',
    nord: 'nord',
    gruvbox: 'gruvbox',
    'gruvbox-dark': 'gruvbox',
    'gruvbox-light': 'gruvbox-light',
    'one-dark': 'one-dark',
    onedark: 'one-dark',
    'one-light': 'one-light',
    onelight: 'one-light',
    solarized: 'solarized',
    'solarized-dark': 'solarized',
    'solarized-light': 'solarized-light',
    kanagawa: 'kanagawa',
    'kanagawa-lotus': 'kanagawa-lotus',
    lotus: 'kanagawa-lotus',
    'rose-pine': 'rose-pine',
    rosepine: 'rose-pine',
    'rose-pine-dawn': 'rose-pine-dawn',
    'rosepine-dawn': 'rose-pine-dawn',
    dawn: 'rose-pine-dawn',
    vesper: 'vesper'
  }
  return aliases[normalized] ?? null
}

export const HERDR_THEME_NAMES: readonly string[] = [
  'catppuccin', 'catppuccin-latte', 'terminal', 'tokyo-night', 'tokyo-night-day', 'dracula', 'nord', 'gruvbox',
  'gruvbox-light', 'one-dark', 'one-light', 'solarized', 'solarized-light', 'kanagawa', 'kanagawa-lotus', 'rose-pine',
  'rose-pine-dawn', 'vesper'
]

/**
 * herdr's `collect_diagnostics` for the keys herdr-ts owns: values that load but are
 * not what was meant. Sound-file checks need the filesystem and live in config-loader.
 */
export function configDiagnostics(config: Config): ConfigProblem[] {
  const out: ConfigProblem[] = []
  const valid = HERDR_THEME_NAMES.join(', ')
  const names: [string, string | null, string][] = [
    ['theme.name', config.themeName.length === 0 ? null : config.themeName, 'catppuccin'],
    ['theme.dark_name', config.themeSelect.darkName, 'catppuccin'],
    ['theme.light_name', config.themeSelect.lightName, 'catppuccin-latte']
  ]
  for (const [field, value, fallback] of names) {
    if (value === null || canonicalThemeName(value) !== null) continue
    out.push({ kind: 'warning', path: field, message: `unknown theme name ${field} = ${JSON.stringify(value)}; using "${fallback}"; valid themes: ${valid}` })
  }
  if (config.ui.sidebarMinWidth > config.ui.sidebarMaxWidth) {
    out.push({
      kind: 'warning',
      path: 'ui.sidebar_min_width',
      message: `ui.sidebar_min_width (${config.ui.sidebarMinWidth}) is greater than sidebar_max_width (${config.ui.sidebarMaxWidth})`
    })
  }
  if (config.server.headlessCols === 0 || config.server.headlessRows === 0) {
    out.push({
      kind: 'warning',
      path: 'server.headless_cols',
      message: `server.headless_cols and server.headless_rows must be greater than zero (got ${config.server.headlessCols}x${config.server.headlessRows})`
    })
  }
  const title = parseWindowTitle(config.ui.windowTitle)
  if (typeof title === 'string') out.push({ kind: 'warning', path: 'ui.window_title', message: `ui.window_title ${title}; leaving the window title alone` })
  return out
}

/** One part of a parsed `ui.window_title`. */
export type WindowTitlePart = { readonly literal: string } | { readonly token: 'hostname' | 'workspace' | 'tab' | 'pane' | 'terminal_title' }

/**
 * herdr's `WindowTitleTemplate::parse`: `{token}`, `{{`/`}}` escapes. Null for an empty
 * template (leave the title alone), a string describing the error when invalid.
 */
export function parseWindowTitle(template: string): WindowTitlePart[] | null | string {
  if (template.length === 0) return null
  const parts: WindowTitlePart[] = []
  let literal = ''
  const tokens = ['hostname', 'workspace', 'tab', 'pane', 'terminal_title'] as const
  for (let i = 0; i < template.length; i += 1) {
    const ch = template[i] as string
    if (ch === '{' && template[i + 1] === '{') {
      literal += '{'
      i += 1
    } else if (ch === '}' && template[i + 1] === '}') {
      literal += '}'
      i += 1
    } else if (ch === '{') {
      const close = template.indexOf('}', i + 1)
      if (close < 0) return "has an unclosed '{'"
      const name = template.slice(i + 1, close)
      const token = tokens.find((entry) => entry === name.trim())
      if (token === undefined) return `has unknown token '{${name}}'`
      if (literal.length > 0) parts.push({ literal })
      literal = ''
      parts.push({ token })
      i = close
    } else if (ch === '}') {
      return "has an unmatched '}'"
    } else {
      literal += ch
    }
  }
  if (literal.length > 0) parts.push({ literal })
  return parts.length === 0 ? null : parts
}

function structuredCopy(config: Config): Config {
  return JSON.parse(JSON.stringify(config)) as Config
}

/** Every key the schema knows, dotted, herdr's names first. For tests and tooling. */
export function configKeys(): string[] {
  return FIELDS.map((field) => field.key)
}

/** Keys that load but have no effect yet, with why. `scripts/herdr-parity.mjs` reads the table instead. */
export function parsedOnlyKeys(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const field of FIELDS) if (field.parsed !== undefined) out[field.key] = field.parsed
  return out
}
