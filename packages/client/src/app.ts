/**
 * The multiplexer client: the render loop, the keymap, and the input router.
 *
 * ## What moved in phase 4
 *
 * Phase 2's `TuiApp` owned the panes and the layout. It does not any more. Workspaces,
 * tabs, panes, the layout tree and focus live in the daemon, because two clients
 * attached to one session have to agree about them; this client holds a
 * `SessionStateSnapshot` and changes it by calling the daemon. What stays here is
 * everything the daemon must not know: the screen size, the sidebar, the tab bar, the
 * cell buffers, the diff, and where on the screen a click landed.
 *
 * ## The render loop, and why it pulls
 *
 * Unchanged from phase 2, and still the reason a hidden pane is cheap. The daemon
 * sends `session.output { id, sequence }` — a notification — and the client decides
 * whether it cares. An output event for a pane that is not on screen sets one boolean
 * and stops: no snapshot is fetched, composed, diffed or encoded. `state.changed` is
 * the same idea for the model: it carries a revision, not the model.
 *
 * A frame is: fetch snapshots for dirty *visible* panes, compose them into the back
 * buffer, diff against the front buffer, encode the spans, write. Frames are coalesced
 * to FRAME_INTERVAL_MS and never overlap.
 *
 * ## Borders are the pane's size
 *
 * Each pane is drawn inside a block, so the session's geometry is the block's *inner*
 * rect. The client resizes a session when its inner rect changes, which is also the
 * only place SIGWINCH has to propagate to.
 */

import { spawn } from 'node:child_process'
import type { DaemonClient } from '@leap-chorus/daemon'
import type {
  ClaudeModsStatus,
  EventMessage,
  IntegrationInstallResult,
  IntegrationListResult,
  PaneRecord,
  TabRecord,
  SessionStateSnapshot,
  TerminalSnapshot,
  WireLayoutNode
} from '@leap-chorus/protocol'
import {
  BORDER_ALL,
  DEFAULT_STYLE,
  PLAIN_BORDER,
  ROUND_BORDER,
  ScreenBuffer,
  contains,
  diffBuffers,
  encodeFrame,
  fullSpans,
  renderBlock,
  renderParagraph,
  span,
  truncate,
  type BorderChars,
  type DiffSpan,
  type Rect,
  type Style
} from '@leap-chorus/tui'
import {
  COMMANDS,
  DEFAULT_CONFIG,
  HERDR_KEY_ACTIONS,
  canonicalChord,
  popupBox,
  prefixChords,
  resolveKeymap,
  splitBorders,
  parseWindowTitle,
  SOUND_AGENT_ALIASES,
  CJK_IME_AGENT_NAMES,
  type Config,
  type ConfigProblem,
  type HostAppearance
} from '@leap-chorus/core'
import {
  InputDecoder,
  LEGACY_PROTOCOL,
  MOD_ALT,
  MOD_CTRL,
  MOD_SHIFT,
  MOD_SUPER,
  encodeBracketedPaste,
  encodeKey,
  encodeMouse,
  hasModifier,
  type InputEvent,
  type Key,
  type MouseEvent
} from '@leap-chorus/input'
import { ATTR_BOLD, ATTR_INVERSE, ATTR_UNDERLINE, encodeWritePayload } from '@leap-chorus/protocol'
import {
  EMPTY_STATE,
  activeTab,
  activeWorkspace,
  paneById,
  orderedWorkspaces,
  agentBadge,
  paneTitle,
  panesOf,
  tabTitle,
  toLayoutNode,
  workspaceById,
  workspaceTitle,
  tabsOf,
  visiblePanes,
  setStatusIndicatorStyle,
  type VisiblePane
} from './model.js'
import { ConfirmDialog, confirmArea, type ConfirmOutcome } from './confirm.js'
import {
  ContextMenu,
  PromptDialog,
  promptArea,
  type MenuOutcome,
  type PromptOutcome
} from './prompt.js'
import { playSound, type SoundKind } from './sound.js'
import {
  TabBarRight,
  renderWindowTitle,
  showSystemNotification,
  terminalNotificationSequence,
  windowTitleSequence
} from './herdr-ui.js'
import type { ScmOutcome } from './scm.js'
import { drawerCommand, drawerMenu } from './drawers.js'
import { editorArgs, explainNoEditor, resolveExternalEditor, type ExternalEditor } from './editor.js'
import { copyToClipboard, writeClipboard } from './clipboard.js'
import { offsetFromThumbTop, renderPaneScrollbar, reservesGutter, scrollbarThumb, wordBoundsAt, type ScrollMetrics } from './pane-scrollbar.js'
import { WorktreeCreateDialog, WorktreeOpenDialog, WorktreeRemoveDialog, type AnyWorktreeDialog, type WorktreeOutcome } from './worktree-dialogs.js'
import type { HerdrWorktreeParams, HerdrWorktreeResult } from '@leap-chorus/protocol'
import { optionComposedHint, SIMPLE_KEYS_NOTICE } from './simple-keys.js'
import { CLIPBOARD_TOAST_MS, NotificationToasts, renderClipboardToast, renderNotificationCard } from './toasts.js'
import { CopyMode, type CopyHost, type CopyMetrics } from './copy-mode.js'
import { KeyHelp, keyHelpGroups, labelsFor } from './key-help.js'
import type { ShortcutRow } from './shortcuts.js'
import { GotoNavigator, type GotoOutcome } from './goto.js'
import type { ExplorerOutcome } from './explorer.js'
import { SidebarPanels, panelSettings, type PanelOutcome, type ViewId } from './panel.js'
import type { PreviewOutcome } from './preview.js'
import { pagerArgs, type PanelKey, type SearchOutcome } from './search.js'
import { BRANCH_HINT, BranchPicker, type BranchOutcome } from './branch.js'
import type {
  GitBranchesResult,
  GitDrawerActionId,
  GitDrawerActionResult,
  GitDrawerId,
  GitDrawerResult,
  GitDrawerRow,
  GitFirstChangeResult,
  GitDiffResult,
  GitRepoSummary,
  GitStatusResult,
  GitSummaryResult,
  GitSyncResult,
  GitSuggestResult,
  SearchContentResult,
  SearchFilesResult,
  PaneEditScrollbackResult,
  WorktreeRemoveResult
} from '@leap-chorus/protocol'
import { shellQuote } from './compat.js'
import { DIFF_HINT, DiffView, diffArea, type DiffOutcome, type DiffSubject } from './diffview.js'
import { SettingsDialog, describeChord, settingsArea, type SettingsOutcome } from './settings.js'
import { buildKeymap, isPrefix, type Keymap } from './keymap.js'
import {
  agentPanelOrder,
  emptyHitRegions,
  GRIP_VERTICAL,
  paletteOf,
  renderSidebar,
  RAIL_WIDTH,
  renderDividerGrips,
  renderPaneButtons,
  renderSidebarRail,
  renderStatusBar,
  type StatusContent,
  renderTabBar,
  worktreeEntries,
  type HitRegions,
  type Palette
} from './chrome.js'
import { blitSnapshot, snapshotCursor } from './frame.js'
import { drawPanel } from './overlay.js'

/** Frame budget. 16 ms is one 60 Hz frame; PHASE-2's p99 target is the same number. */
export const FRAME_INTERVAL_MS = 16

/** Legacy names phase 2 exported. Kept so a caller that imported them still builds. */
export const PREFIX_BYTE = '\x02'
export const PREFIX_CODE = 0x02

const STATUS_ROWS = 1
const TAB_BAR_ROWS = 1
/** Below this width the sidebar is not drawn, whatever the config says. */
/** Narrower than this and the sidebar is a column of truncation, not a list. */
const MIN_SIDEBAR_WIDTH = 12

const MIN_COLS_FOR_SIDEBAR = 60

/** Per-pane render cache. Everything else about a pane comes off the model. */
interface PaneView {
  snapshot: TerminalSnapshot | null
  /** Set by an output event; cleared when a snapshot is fetched. */
  dirty: boolean
  /** Inner geometry last pushed to the daemon, so a resize is sent once per change. */
  cols: number
  rows: number
  fetching: boolean
  sessionId: string | null
}

export interface AppOptions {
  readonly client: DaemonClient
  readonly cols: number
  readonly rows: number
  /** Where encoded frames go. A Screen in production, a capture buffer in tests. */
  write(data: string): void
  readonly synchronizedOutput?: boolean
  /** The program the first pane of a new split runs. Absent means the config's shell. */
  readonly command?: string
  readonly args?: readonly string[]
  readonly cwd?: string
  /** Called when the user quits, detaches, or the daemon goes away. */
  onExit?(reason: string): void
  /** Skip the status bar. The benchmark measures pane rendering, not chrome. */
  readonly statusBar?: boolean
  /**
   * Render on a timer in response to events. On by default.
   *
   * A driver that calls `render()` itself — a test counting frames, the benchmark
   * timing them — must turn this off, or the app's own scheduled frames consume the
   * dirty flags first and the driver measures the empty frames that follow.
   */
  readonly autoRender?: boolean
  /** Start from this config instead of asking the daemon. Tests only. */
  readonly config?: Config
  /** The outer terminal's appearance, probed at startup, for `theme.auto_switch`. */
  readonly appearance?: HostAppearance | null
}

export interface FrameStats {
  /** Whole frame: snapshot round trips plus paint. What a user actually waits for. */
  readonly durationMs: number
  /** Time spent waiting on the daemon for snapshots and resizes. */
  readonly fetchMs: number
  /** Compose, diff and encode: the part that is this client's own code. */
  readonly paintMs: number
  readonly bytes: number
  readonly spans: number
  readonly cells: number
  readonly panesComposed: number
  readonly snapshotsFetched: number
}

export class TuiApp {
  private state: SessionStateSnapshot = EMPTY_STATE
  /**
   * The branch line under each workspace row, by workspace id.
   *
   * Fetched, never polled — the same rule the panel follows. It is re-read when the
   * *set of workspaces or their directories* changes, and when a git action in the
   * dock succeeds; a `git commit` typed into a pane needs `r` like everything else.
   * A stale branch here is one line of chrome, which is the trade that keeps a
   * sidebar from forking `git status` every second.
   */
  private repoSummaries = new Map<string, GitRepoSummary>()
  /** The workspace cwds the map was built from, so an unchanged list costs nothing. */
  private summaryKey = ''
  private config: Config = DEFAULT_CONFIG
  private keymap: Keymap
  private palette: Palette
  private hits: HitRegions = emptyHitRegions()

  private readonly views = new Map<string, PaneView>()
  private front: ScreenBuffer
  private back: ScreenBuffer
  private cols: number
  private rows: number
  /**
   * How the sidebar is shown.
   *
   * Three states, not two. `hidden` is what `C-b s` has always meant — give the panes
   * every column. `rail` is what the `«` does: three columns that still say which
   * workspace has a blocked agent and still switch on a click. Collapsing used to
   * mean `hidden`, which threw that away along with the width.
   */
  private sidebarMode: 'full' | 'rail' | 'hidden' = 'full'
  /** A width set by dragging the sidebar edge, or null to follow the config. */
  private sidebarWidthOverride: number | null = null
  /** True while the sidebar edge is being dragged. */
  private draggingSidebar = false
  private draggingPreview: SidebarPanels | null = null
  private prefixArmed = false
  /** Where the pointer is, or -1/-1. Only ever set when hover is enabled. */
  private hoverRow = -1
  private hoverColumn = -1
  /**
   * An open prompt, or null.
   *
   * A status-bar line rather than a modal, following tmux: `C-b ,` renames the tab and
   * `C-b $` the workspace, and the answer is typed where the status bar already is.
   * PHASE-4 deferred modals because the two obvious candidates "would both be guesses
   * at an interaction language phase 5's agent UI will set". Having now built that UI,
   * the answer is that a one-line prompt is enough for a one-line answer, and a modal
   * would be a box drawn around a text field.
   */
  private prompt: {
    dialog: PromptDialog
    kind: 'workspace' | 'tab' | 'pane' | 'new-tab' | 'new-workspace' | 'commit'
    /** The subject: an id, the seeded tab number, or the repository for a commit. */
    id: string
  } | null = null
  /**
   * An open popup menu, or null.
   *
   * The menu carries its own handler rather than a discriminator the app switches on,
   * so adding an entry is one array and one closure at the call site instead of a new
   * arm in a resolver that has to know about every menu in the program.
   */
  private menu: { menu: ContextMenu; choose(id: string): Promise<void> } | null = null
  /** The settings dialog, or null when it is closed. */
  private settings: SettingsDialog | null = null
  /**
   * The Changes overlay, or null when it is closed.
   *
   * What it is showing is remembered while it is open and thrown away when it closes:
   * a patch is of a tree an agent is writing to right now, and reopening on a
   * remembered one would be the one case where showing something stale is worst.
   */
  private diff: DiffView | null = null
  /** The paths the overlay was opened for, so a refresh asks the same question again. */
  private diffPaths: readonly string[] | null = null
  /**
   * The pane the overlay is about, which is **not** always the focused one.
   *
   * Clicking `±` on an agent row opens that agent's changes without moving focus — the
   * whole point of the agents list is reaching something you are not looking at — so a
   * refresh that asked about the focused pane would quietly answer a different question.
   */
  private diffPaneId: string | null = null
  /**
   * Whether the dock has the keyboard, when it is open at all.
   *
   * It does not always, and that is the whole point of the flag. The dock's job is
   * partly to *open things elsewhere* — a file in `$PAGER`, a diff, `$EDITOR`, a shell
   * in a folder — and until this existed every one of those panes was spawned, focused
   * in the model, and then left unable to receive a single keystroke, because
   * `handleKey` handed everything to the panel for as long as it was open. A pager you
   * cannot scroll is not an opened file. Phase 10's handoff noticed the symptom on
   * click-spawned panes and treated it as a reason not to spawn them; it was this.
   *
   * So: the dock keeps the keyboard while you are working *in* it, and hands it over
   * the moment it opens something to read. The dock stays on screen, dimmed rather
   * than gone, and `C-b e` / `C-b g` / `C-b f` or a click take it back.
   */
  private dockFocused = true
  /**
   * The docked panel — explorer, search and source control — or null when it is closed.
   *
   * Docked where the sidebar goes rather than floating, because it is something you
   * work *beside* — a modal covering the panes would defeat the point of seeing the
   * diff and the code at once. One container holds all three views so that switching
   * between them keeps each one's cursor and scroll; see `panel.ts`.
   */
  private panels: SidebarPanels | null = null
  private readonly panePanels = new Map<string, SidebarPanels>()
  /** The view the dock was showing when it last closed. See `[sidebar] remember-view`. */
  private lastView: ViewId | null = null
  /**
   * The branch picker, or null when it is closed.
   *
   * An overlay rather than a mode of the panel: it is a choice you make and leave, and
   * a 34-column dock is the wrong shape for a filtered list of `origin/feature/…`.
   */
  private branches: BranchPicker | null = null
  /** A pending destructive confirmation, or null. */
  private confirm: ConfirmDialog | null = null
  /**
   * herdr's input modes beyond terminal and prefix: `navigate` (the workspace picker,
   * a cursor walking the sidebar's workspaces) and `resize` (h/j/k/l resize the focused
   * pane). Null is terminal mode.
   */
  private mode: 'navigate' | 'resize' | null = null
  /** Navigate mode's cursor: a workspace id. Nothing is focused until Enter. */
  private navigateCursor: string | null = null
  /** In resize mode, the prefix was pressed: the next key may be the resize binding again. */
  private resizePrefix = false
  /** herdr's key-help overlay (`keys.help`), or null. */
  private keyHelp: KeyHelp | null = null
  /** herdr's public pane ids (`w1:p2`) by our pane id, from `state.get`. */
  private publicPaneIds: Readonly<Record<string, string>> = {}
  /** herdr's public workspace ids (`w1`), keyed by ours: what herdr's worktree API takes. */
  private publicWorkspaceIds: Readonly<Record<string, string>> = {}
  /** herdr's worktree membership per workspace: the sidebar's groups. */
  private worktreeGroups: Readonly<Record<string, { readonly key: string; readonly linked: boolean }>> = {}
  /** Worktree groups collapsed in the sidebar (herdr's `collapsed_groups`). */
  private readonly collapsedGroups = new Set<string>()
  /** herdr's worktree dialogs (new / open / remove), or null. */
  private worktreeDialog: AnyWorktreeDialog | null = null
  /**
   * herdr's mouse text selection: absolute rows (0 = oldest history row), so it stays
   * on the text when the pane scrolls. `dragged` separates a drag from a plain click.
   */
  private selection: {
    paneId: string
    anchor: { row: number; col: number }
    cursor: { row: number; col: number }
    dragged: boolean
    /** A double-click word selection: copied on release even without a drag. */
    word: boolean
  } | null = null
  /** The last left press, for herdr's double-click (same pane, ≤350 ms, ±1 cell). */
  private lastPress: { paneId: string; at: number; column: number; row: number } | null = null
  /** herdr's Ctrl+hover link: the screen cells to underline, or null. */
  private linkHover: { paneId: string; y: number; x0: number; x1: number } | null = null
  /** The cell the last Ctrl+hover lookup was for, so a sweep within one cell asks once. */
  private linkHoverCell = ''
  /** A scrollbar thumb being dragged: which pane, and where on the thumb it was grabbed. */
  private scrollDrag: { paneId: string; grab: number; sentAt: number } | null = null
  /** herdr's copy mode on one pane, or null. */
  private copy: CopyMode | null = null
  /** herdr's Go To navigator (`keys.goto`), or null. */
  private goto: GotoNavigator | null = null
  /** The divider being dragged, or null. See `handleDivider`. */
  private drag: {
    tabId: string
    path: readonly boolean[]
    direction: 'horizontal' | 'vertical'
    /** Set once the pointer actually moves, which is what separates a drag from a click. */
    moved: boolean
  } | null = null
  /**
   * A sidebar workspace row being dragged to a new place: herdr's `workspace.move`, or
   * `workspace.move_block` for a worktree group. `before` is where it would land
   * (undefined: the end); `line` the row the accent drop line is drawn on.
   */
  /** herdr's popup (`state.popup`): its terminal view, outside `views` because it is in no layout. */
  private popupView: PaneView | null = null
  private rowDrag: { workspaceId: string; moved: boolean; before: string | undefined; line: number } | null = null
  private status = ''
  private forceRepaint = true
  /** Where the last frame left the cursor, so an unchanged frame can write nothing. */
  private lastCursor: string | null = null
  private readonly decoder = new InputDecoder()
  private idleTimer: NodeJS.Timeout | null = null
  private renderScheduled: NodeJS.Timeout | null = null
  private rendering = false
  private renderPending = false
  private closed = false
  private unsubscribe: (() => void) | null = null
  private lastFrame: FrameStats | null = null
  /**
   * The in-flight `state.get`, or null.
   *
   * A burst of `state.changed` events must cost one round trip, not one each — but a
   * caller that joins an in-flight refresh still has to end up with state newer than
   * its own request, so joining returns the same promise *and* marks another pass.
   * Returning early instead was a real bug: `split()` would resolve holding the state
   * from before its own split, because the event the split caused had already started
   * a refresh.
   */
  private refreshPromise: Promise<void> | null = null
  private refreshPending = false
  /**
   * Input events are handled one at a time, in order.
   *
   * Phase 2 could dispatch a keystroke synchronously because focus was local. It is not
   * any more: `prefix h` is a round trip to the daemon, and anything typed while that
   * round trip is in flight would reach the pane that *had* focus. So each event waits
   * for the one before it to finish, which is also what a user means by typing.
   */
  private inputChain: Promise<void> = Promise.resolve()

  private constructor(private readonly options: AppOptions) {
    this.cols = options.cols
    this.rows = options.rows
    this.front = new ScreenBuffer(this.cols, this.rows)
    this.back = new ScreenBuffer(this.cols, this.rows)
    this.config = options.config ?? DEFAULT_CONFIG
    this.keymap = buildKeymap(this.config)
    this.palette = paletteOf(this.config, options.appearance ?? null)
    setStatusIndicatorStyle(this.config.ui.statusIndicators)
    this.sidebarMode = this.initialSidebarMode(this.config)
    if (options.config !== undefined) {
      // A config handed in (by `main.ts`, or a test) is the launch config: launch-only
      // keys have been read, and the tab bar's live segments start now.
      this.configApplied = true
      this.configureTabBarRight()
    }
  }

  /**
   * The sidebar a session starts with: none when `ui.sidebar` is off, herdr's collapsed
   * presentation when `ui.sidebar_start_collapsed` asks (read once, at launch), else full.
   */
  private initialSidebarMode(config: Config): 'full' | 'rail' | 'hidden' {
    if (!config.ui.sidebar) return 'hidden'
    if (config.ui.sidebarStartCollapsed) return config.ui.sidebarCollapsedMode === 'hidden' ? 'hidden' : 'rail'
    return 'full'
  }

  /** Where herdr's `toggle_sidebar` collapses to: the rail (`compact`) or nothing. */
  private collapsedSidebarMode(): 'rail' | 'hidden' {
    return this.config.ui.sidebarCollapsedMode === 'hidden' ? 'hidden' : 'rail'
  }

  /** Whether `applyConfig` has run once: launch-only keys apply on the first pass only. */
  private configApplied = false

  /** `ui.tab_bar_right`'s live segments, rebuilt when the config changes. */
  private tabBarRight: TabBarRight | null = null
  /** A title `client.window_title.set` put up; it holds until cleared. */
  private apiWindowTitle: string | null = null
  /** The last OSC 2 written, so an unchanged title is not resent every frame. */
  private lastWindowTitle: string | null = null
  /** `ui.window_title`, parsed; null until first needed after a config change. */
  private windowTitleTemplate: ReturnType<typeof parseWindowTitle> | null = null

  private configureTabBarRight(): void {
    this.tabBarRight?.dispose()
    this.tabBarRight = null
    const { tabBarRight, tabBarRightSeparator } = this.config.ui
    if (tabBarRight.length === 0) return
    this.tabBarRight = new TabBarRight(tabBarRight, tabBarRightSeparator, () => this.invalidate())
  }

  /**
   * herdr's `ui.window_title`: render the template from the focused workspace, tab and
   * pane, and send it when it changed. An API title wins until cleared; an empty or
   * invalid template leaves the terminal's title alone.
   */
  private updateWindowTitle(): void {
    if (this.apiWindowTitle !== null) return
    if (this.windowTitleTemplate === null) this.windowTitleTemplate = parseWindowTitle(this.config.ui.windowTitle)
    const parts = this.windowTitleTemplate
    if (parts === null || typeof parts === 'string') return
    const workspace = activeWorkspace(this.state)
    // Nothing to name before the first state arrives.
    if (workspace === null) return
    const tab = activeTab(this.state)
    const pane = this.state.focusedPaneId === null ? null : paneById(this.state, this.state.focusedPaneId)
    const title = renderWindowTitle(parts, {
      workspace: workspace === null ? '' : workspaceTitle(workspace),
      tab: tab === null ? '' : tabTitle(tab),
      pane: pane?.label ?? '',
      terminalTitle: pane?.title ?? ''
    })
    if (title === null || title === this.lastWindowTitle) return
    this.lastWindowTitle = title
    this.options.write(windowTitleSequence(title))
  }

  static async start(options: AppOptions): Promise<TuiApp> {
    const app = new TuiApp(options)
    if (options.config === undefined) await app.loadConfig()
    await app.refreshState()
    // A daemon with no session yet is the normal first-run case, and this client is the
    // one that knows what the first pane should run — `leap-chorus -- vim` means vim.
    if (app.state.workspaces.length === 0) await app.createFirstWorkspace()
    // Every pane's output matters to this client, because any of them may become
    // visible; subscription is per session and costs one notification per 16 ms.
    await app.subscribeAll()
    app.unsubscribe = options.client.onEvent((event) => app.handleEvent(event))
    await app.render()
    return app
  }

  /** Bring a session into being, running whatever this client was told to run. */
  private async createFirstWorkspace(): Promise<void> {
    await this.options.client.call('workspace.create', {
      focus: true,
      ...(this.options.cwd === undefined ? {} : { cwd: this.options.cwd }),
      ...(this.options.command === undefined ? {} : { command: this.options.command }),
      ...(this.options.args === undefined ? {} : { args: this.options.args })
    })
    await this.refreshState()
  }

  // -------------------------------------------------------------------------
  // Model
  // -------------------------------------------------------------------------

  private async loadConfig(): Promise<void> {
    try {
      const result = await this.options.client.call('config.get', {})
      this.applyConfig(result.config as Config, result.problems as readonly ConfigProblem[], result.errors)
    } catch {
      // A daemon too old to answer `config.get` is still a daemon worth attaching to.
    }
  }

  private applyConfig(config: Config, problems: readonly ConfigProblem[], errors: readonly string[]): void {
    const followChanged = this.config.sidebar.followPane !== config.sidebar.followPane
    this.config = config
    if (followChanged) {
      for (const panels of this.panePanels.values()) panels.browser.pinned = !config.sidebar.followPane
      if (config.sidebar.followPane) void this.followBrowserPane()
    }
    this.keymap = buildKeymap(config)
    this.commandManifest = null
    this.palette = paletteOf(config, this.options.appearance ?? null)
    setStatusIndicatorStyle(config.ui.statusIndicators)
    // `sidebar_start_collapsed` is read at launch only, as herdr's ("takes effect on the
    // next launch"); a reload keeps the sidebar's current collapse.
    this.sidebarMode = !this.configApplied
      ? this.initialSidebarMode(config)
      : !config.ui.sidebar ? 'hidden' : this.sidebarMode === 'hidden' ? 'full' : this.sidebarMode
    this.configApplied = true
    this.windowTitleTemplate = null
    this.configureTabBarRight()
    this.updateWindowTitle()
    // The dock takes the new `[sidebar]` block **without being rebuilt**, which is what
    // criterion 7 asks for: `C-b R` changes the icon theme, the layout and the footer
    // while the panel stays open on the row the cursor was on.
    this.panels?.applySettings(panelSettings(config))
    // Turning the footer or `unified` on asks for something the dock had no reason to
    // fetch a moment ago. Fire and forget rather than awaited, because `applyConfig` is
    // the synchronous seam every caller of it depends on — and a footer that appears a
    // round trip later is fine, where a reload that blocked on git would not be.
    void this.primeForSettings()
    const complaints = [...errors, ...problems.map((problem) => problem.message)]
    if (complaints.length > 0) {
      this.status = complaints.length === 1 ? (complaints[0] as string) : `${complaints[0] as string} (+${complaints.length - 1})`
    }
    this.invalidate()
  }

  /** Pull the session model. Coalesced: a burst of `state.changed` costs one round trip. */
  private refreshState(): Promise<void> {
    if (this.refreshPromise !== null) {
      this.refreshPending = true
      return this.refreshPromise
    }
    const run = async (): Promise<void> => {
      try {
        for (;;) {
          this.refreshPending = false
          const { state, publicPaneIds, publicWorkspaceIds, worktrees } = await this.options.client.call('state.get', {})
          if (publicPaneIds !== undefined) this.publicPaneIds = publicPaneIds
          if (publicWorkspaceIds !== undefined) this.publicWorkspaceIds = publicWorkspaceIds
          if (worktrees !== undefined) this.worktreeGroups = worktrees
          this.adoptState(state)
          if (!this.refreshPending) return
        }
      } catch {
        // A failed refresh leaves the last known model on screen, which is the right
        // thing to show while a daemon is busy or a socket is draining.
      } finally {
        this.refreshPromise = null
      }
    }
    this.refreshPromise = run()
    return this.refreshPromise
  }

  private adoptState(state: SessionStateSnapshot): void {
    const previous = this.state
    this.state = state
    // herdr's `previous_pane_id`, for `last_pane`: the pane focused before this one.
    if (previous.focusedPaneId !== null && previous.focusedPaneId !== state.focusedPaneId) this.previousPaneId = previous.focusedPaneId
    this.ringForAgentChanges(previous, state)
    const popupSession = state.popup?.sessionId ?? null
    if (popupSession !== (this.popupView?.sessionId ?? null)) {
      this.popupView = popupSession === null ? null : { snapshot: null, dirty: true, cols: 0, rows: 0, fetching: false, sessionId: popupSession }
      if (popupSession !== null) void this.subscribe(popupSession)
      this.invalidate()
    }
    if (this.config.keys.preset === 'simple' && !this.simpleNoticeShown && state.focusedPaneId !== null) {
      const agent = paneById(state, state.focusedPaneId)?.agent
      if (agent !== null && agent !== undefined) {
        this.simpleNoticeShown = true
        this.setStatus(SIMPLE_KEYS_NOTICE)
      }
    }
    this.updateWindowTitle()
    void this.refreshRepoSummaries()
    for (const [id, panels] of this.panePanels) {
      if (!state.panes.some((pane) => pane.paneId === id)) {
        panels.browser.dispose()
        this.panePanels.delete(id)
        if (this.panels === panels) {
          this.cancelDockDrag()
          this.panels = null
        }
      }
    }
    if (previous.focusedPaneId !== state.focusedPaneId && this.panels !== null &&
        !this.panels.browser.pinned) {
      void this.followBrowserPane()
    }

    // Retire views for panes that are gone, and make views for panes that are new.
    const live = new Set(state.panes.map((pane) => pane.paneId))
    for (const paneId of [...this.views.keys()]) {
      if (!live.has(paneId)) this.views.delete(paneId)
    }
    for (const pane of state.panes) {
      const view = this.views.get(pane.paneId)
      if (view === undefined) {
        this.views.set(pane.paneId, {
          snapshot: null,
          dirty: true,
          cols: 0,
          rows: 0,
          fetching: false,
          sessionId: pane.sessionId
        })
        if (pane.sessionId !== null) void this.subscribe(pane.sessionId)
        continue
      }
      if (view.sessionId !== pane.sessionId) {
        // The pane was rebound to a different terminal; everything cached is stale.
        view.sessionId = pane.sessionId
        view.snapshot = null
        view.dirty = true
        view.cols = 0
        view.rows = 0
        if (pane.sessionId !== null) void this.subscribe(pane.sessionId)
      }
    }

    // An empty model means the session ended — closing the last pane closes its tab,
    // then its workspace, then the session, and the client's job is over. Empty on the
    // *first* refresh is a different thing entirely: a daemon that has no session yet,
    // which is the normal first run, and `createFirstWorkspace` is about to fix it.
    if (state.panes.length === 0 && previous.panes.length > 0) {
      this.options.onExit?.('no panes left')
      return
    }
    if (previous.revision !== state.revision) this.invalidate()
  }

  private async subscribeAll(): Promise<void> {
    await Promise.all(
      this.state.panes.flatMap((pane) => (pane.sessionId === null ? [] : [this.subscribe(pane.sessionId)]))
    )
  }

  private async subscribe(sessionId: string): Promise<void> {
    try {
      await this.options.client.call('session.subscribe', { id: sessionId })
    } catch {
      // A session that vanished between the model and the subscribe will come back as
      // an exit event; there is nothing to recover here.
    }
  }

  private viewForSession(sessionId: string): { paneId: string; view: PaneView } | null {
    for (const [paneId, view] of this.views) {
      if (view.sessionId === sessionId) return { paneId, view }
    }
    return null
  }

  // -------------------------------------------------------------------------
  // Public surface (tests and the benchmark drive the app through this)
  // -------------------------------------------------------------------------

  get paneCount(): number {
    return this.state.panes.length
  }

  get focusedPaneId(): string {
    return this.state.focusedPaneId ?? ''
  }

  get isZoomed(): boolean {
    return activeTab(this.state)?.zoomed ?? false
  }

  get lastFrameStats(): FrameStats | null {
    return this.lastFrame
  }

  get sessionState(): SessionStateSnapshot {
    return this.state
  }

  get activeConfig(): Config {
    return this.config
  }

  /** Panes of the active tab, in layout order. */
  paneIds(): string[] {
    const tab = activeTab(this.state)
    if (!tab) return []
    return visiblePanes({ ...this.state, tabs: this.state.tabs.map((entry) => (entry.tabId === tab.tabId ? { ...entry, zoomed: false } : entry)) }, this.contentArea()).map(
      (pane) => pane.paneId
    )
  }

  /**
   * Move focus.
   *
   * Returns a promise because focus lives in the daemon now: a caller that wants to
   * observe the new focus has to wait for the round trip. Phase 2's version was
   * synchronous because the layout was local.
   */
  setFocus(id: string): Promise<unknown> {
    return this.call('pane.focus', { paneId: id })
  }

  setZoom(zoomed: boolean): Promise<unknown> {
    return this.call('pane.zoom', { mode: zoomed ? 'on' : 'off' })
  }

  /** The runtime session behind a pane, for a caller that needs to write to it. */
  sessionIdOf(paneId: string): string | null {
    return paneById(this.state, paneId)?.sessionId ?? null
  }

  /** The session behind the focused pane. */
  get focusedSessionId(): string | null {
    return this.state.focusedPaneId === null ? null : this.sessionIdOf(this.state.focusedPaneId)
  }

  /** Layout rect of a pane, borders included. Null when it is not on screen. */
  rectOf(id: string): Rect | null {
    return this.visiblePanes().find((pane) => pane.paneId === id)?.rect ?? null
  }

  visiblePanes(): VisiblePane[] {
    return visiblePanes(this.state, this.contentArea())
  }

  /** Split the focused pane. Returns the new pane id, or null when the daemon refused. */
  async split(direction: 'horizontal' | 'vertical'): Promise<string | null> {
    try {
      const result = await this.options.client.call('pane.split', {
        direction: direction === 'horizontal' ? 'right' : 'down',
        ...(this.options.cwd === undefined ? {} : { cwd: this.options.cwd }),
        ...(this.options.command === undefined ? {} : { command: this.options.command }),
        ...(this.options.args === undefined ? {} : { args: this.options.args })
      })
      await this.refreshState()
      return result.paneId ?? null
    } catch (error) {
      this.setStatus(`split failed: ${messageOf(error)}`)
      this.requestRender()
      return null
    }
  }

  // -------------------------------------------------------------------------
  // Geometry
  // -------------------------------------------------------------------------

  private showSidebar(): boolean {
    return this.sidebarMode !== 'hidden' && this.cols >= MIN_COLS_FOR_SIDEBAR
  }

  /**
   * Which side the dock takes. `[sidebar] dock`, and left unless asked.
   *
   * Read through a method rather than inlined, because four places need it and a
   * fifth — the drag handler — needs to know which edge it is dragging.
   */
  private dockRight(): boolean {
    return this.config.sidebar.dock === 'right'
  }

  /** Whether panes are drawn inside a box at all. `off` gives the columns back. */
  /**
   * Whether panes are framed this frame.
   *
   * Two keys meet here: our `ui.pane-borders` picks the glyphs and can turn frames
   * off, and herdr's `ui.pane_borders` says when: `auto` frames panes only when the tab
   * shows more than one, `always` also frames a lone pane (herdr: only with
   * `pane_outer_borders` on, since every edge of a lone pane is an outer edge), `off`
   * never frames.
   */
  private paneBorders(visibleCount = this.visiblePanes().length): boolean {
    if (this.config.ui.paneBorders === 'off') return false
    switch (this.config.ui.paneBordersMode) {
      case 'off':
        return false
      case 'always':
        return visibleCount > 1 || this.config.ui.paneOuterBorders
      case 'auto':
        return visibleCount > 1
    }
  }

  /**
   * The box-drawing set every framed thing in the client uses.
   *
   * One answer for panes and dialogs alike, because a program with rounded panes and
   * square dialogs is the same defect phase 12 set out to fix — eight decisions by
   * eight authors in one window. `off` still answers `ROUND_BORDER`: nothing draws a
   * pane border then, but the dialogs still have to be drawn with something.
   */
  private borderChars(): BorderChars {
    return this.config.ui.paneBorders === 'plain' ? PLAIN_BORDER : ROUND_BORDER
  }

  private panelArea(): Rect | null {
    const area = this.sidebarArea()
    if (area === null || this.panels?.active() !== 'preview') return area
    return { ...area, x: area.x + (this.dockRight() ? 1 : 0), width: area.width - 1 }
  }

  private sidebarArea(): Rect | null {
    if (!this.showSidebar()) return null
    const height = Math.max(0, this.rows - this.statusRows())
    // A drag overrides the configured width for this client only. Sidebar geometry is
    // presentation: the daemon must never learn it, because the next client to attach
    // may be a different size. See `packages/protocol/src/session-model.ts`.
    if (this.sidebarMode === 'rail') {
      return { x: this.dockRight() ? this.cols - RAIL_WIDTH : 0, y: 0, width: RAIL_WIDTH, height }
    }
    // The panel needs room a workspace list does not: a path plus its status letter.
    const configured = this.sidebarWidthOverride ?? this.config.ui.sidebarWidth
    // The dock asks for its own width, because how much it needs depends on which view
    // is showing: three of them are lists of paths and the fourth is a file. See
    // `SidebarPanels.preferredWidth`.
    const wanted =
      this.panels === null ? Math.min(configured, Math.floor(this.cols / 3)) : this.panels.preferredWidth(this.cols, configured)
    // herdr's `ui.sidebar_min_width` / `sidebar_max_width` bound the workspace strip; a
    // min above the max is ignored, as herdr keeps the previous bounds. The dock's own
    // views (explorer, search, changes) keep the width they ask for.
    const { sidebarMinWidth: low, sidebarMaxWidth: high } = this.config.ui
    const bounded = this.panels === null && low <= high ? Math.min(high, Math.max(low, wanted)) : wanted
    const width = Math.max(MIN_SIDEBAR_WIDTH, bounded)
    // Capped at a third of the screen on both sides, so docking right can no more
    // collapse the panes than docking left can. At 80 columns that is 26 for the dock
    // and 54 for everything else, which is criterion 9's case.
    return { x: this.dockRight() ? Math.max(0, this.cols - width) : 0, y: 0, width, height }
  }

  /** Where the panes and chrome start, given which side the dock is on. */
  private contentLeft(): number {
    const sidebar = this.sidebarArea()
    if (sidebar === null) return 0
    return this.dockRight() ? 0 : sidebar.width
  }

  private statusRows(): number {
    return this.options.statusBar === false || !this.config.ui.statusBar ? 0 : STATUS_ROWS
  }

  private tabBarRows(): number {
    if (!this.config.ui.tabBar) return 0
    // herdr's `ui.hide_tab_bar_when_single_tab`.
    if (this.config.ui.hideTabBarWhenSingleTab) {
      const workspace = activeWorkspace(this.state)
      if (workspace !== null && tabsOf(this.state, workspace.workspaceId).length <= 1) return 0
    }
    return TAB_BAR_ROWS
  }

  /** herdr's `ui.tab_bar_position`: the tab row above the panes, or below them. */
  private tabBarAtBottom(): boolean {
    return this.config.ui.tabBarPosition === 'bottom'
  }

  private tabBarArea(): Rect | null {
    if (this.tabBarRows() === 0) return null
    const sidebar = this.sidebarArea()
    const x = this.contentLeft()
    const width = sidebar === null ? this.cols : this.cols - sidebar.width
    const y = this.tabBarAtBottom() ? Math.max(0, this.rows - this.statusRows() - TAB_BAR_ROWS) : 0
    return { x, y, width: Math.max(0, width), height: TAB_BAR_ROWS }
  }

  /** Where panes go: the screen minus sidebar, tab bar and status bar. */
  private contentArea(): Rect {
    const sidebar = this.sidebarArea()
    const x = this.contentLeft()
    const y = this.tabBarAtBottom() ? 0 : this.tabBarRows()
    const width = sidebar === null ? this.cols : this.cols - sidebar.width
    return {
      x,
      y,
      width: Math.max(1, width),
      height: Math.max(1, this.rows - this.tabBarRows() - this.statusRows())
    }
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  private handleEvent(event: EventMessage): void {
    switch (event.event) {
      case 'agent.activity': {
        if (!this.state.panes.some((pane) => pane.paneId === event.activity.paneId)) return
        this.browserPanels(event.activity.paneId, 'explorer').browser.noteActivity(event.activity)
        return
      }
      case 'session.output': {
        if (this.popupView !== null && this.popupView.sessionId === event.id) {
          this.popupView.dirty = true
          this.requestRender()
          return
        }
        const found = this.viewForSession(event.id)
        if (!found) return
        // The whole hidden-pane saving is here: mark, and do nothing else.
        found.view.dirty = true
        if (this.isVisible(found.paneId)) this.requestRender()
        return
      }
      case 'session.exit': {
        const found = this.viewForSession(event.id)
        if (found) found.view.dirty = true
        // The model, not this client, decides what an exit means for the layout.
        void this.refreshState()
        return
      }
      case 'session.title':
        // The daemon records the title on the pane and bumps the revision; the
        // `state.changed` that follows is what redraws the border.
        return
      case 'state.changed':
        if (event.revision === this.state.revision) return
        void this.refreshState()
        return
      case 'config.changed':
        void this.loadConfig()
        return
      case 'client.notification': {
        // herdr's `notification.show`: a custom card, no target.
        this.toasts.push({ kind: 'custom', title: event.title, body: event.body ?? '', paneId: null, ...(event.position === undefined ? {} : { position: event.position }) })
        this.scheduleToastRedraw()
        if (event.sound !== 'none' && this.config.sound.enabled) {
          const kind: SoundKind = event.sound === 'request' ? 'blocked' : 'done'
          const own = kind === 'blocked' ? this.config.sound.blockedPath : this.config.sound.donePath
          if (!playSound(kind, own.length > 0 ? own : this.config.sound.path)) this.options.write('\u0007')
        }
        this.requestRender()
        return
      }
      case 'client.window_title':
        // An explicit title holds until cleared; clearing restores `ui.window_title`.
        this.apiWindowTitle = event.title
        if (event.title !== null) {
          this.lastWindowTitle = event.title
          this.options.write(windowTitleSequence(event.title))
        } else {
          this.lastWindowTitle = null
          this.updateWindowTitle()
          // An empty template leaves the terminal's own title, as herdr does.
          if (this.lastWindowTitle === null) this.options.write('\u001b]2;\u0007')
        }
        return
      case 'daemon.shutdown':
        this.options.onExit?.('daemon shut down')
        return
    }
  }

  private isVisible(paneId: string): boolean {
    return this.visiblePanes().some((pane) => pane.paneId === paneId)
  }

  // -------------------------------------------------------------------------
  // Input
  // -------------------------------------------------------------------------

  /**
   * Route a chunk of raw terminal input.
   *
   * Bytes go to the decoder, which frames them and says what each one was; this decides
   * where each event goes. Keys are either a command (after the prefix, or bound
   * directly) or encoded for the focused pane against *that pane's* keyboard protocol.
   */
  handleInput(data: Buffer | string): void {
    if (this.closed) return
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
    this.dispatchEvents(this.decoder.push(bytes))
    this.scheduleIdleFlush()
  }

  /**
   * Tell the decoder no more bytes are coming.
   *
   * This is what turns a held `ESC` into the Escape key. It is a timer rather than a
   * heuristic because nothing in the byte stream distinguishes "Escape" from "the first
   * byte of an arrow key that has not finished arriving".
   */
  flushInput(): void {
    if (this.closed) return
    this.idleTimer = null
    this.dispatchEvents(this.decoder.flushIdle())
  }

  private scheduleIdleFlush(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    if (!this.decoder.hasPendingInput) return
    const timer = setTimeout(() => this.flushInput(), this.decoder.idleTimeoutMs)
    timer.unref()
    this.idleTimer = timer
  }

  private dispatchEvents(events: readonly InputEvent[]): void {
    if (events.length === 0) return
    this.inputChain = this.inputChain.then(
      () => this.dispatchInOrder(events),
      () => this.dispatchInOrder(events)
    )
  }

  private async dispatchInOrder(events: readonly InputEvent[]): Promise<void> {
    for (const event of events) {
      switch (event.type) {
        case 'key':
          await this.handleKey(event.key, event.bytes)
          break
        case 'mouse':
          await this.handleMouse(event.mouse)
          break
        case 'paste':
          this.handlePaste(event.data)
          break
        case 'focus':
          // Decoded rather than forwarded: a pane that never asked for mode 1004 must
          // not receive focus reports. It tells notifications whether the user is
          // looking, and herdr's `ui.redraw_on_focus_gained` repaints on the way back.
          this.outerFocused = event.focused
          if (event.focused && this.config.ui.redrawOnFocusGained) this.invalidate()
          break
        case 'unknown':
          // A sequence this build does not model still reaches the pane verbatim, which
          // is how a terminal feature nobody here has heard of keeps working.
          this.sendToFocused(event.bytes)
          break
      }
    }
  }

  /**
   * The character a keystroke typed, or undefined when it typed none.
   *
   * `Key.char` is the **unshifted** codepoint by design — `S` arrives as `s` plus
   * Shift, so that a binding written `H` fires under both the legacy and the kitty
   * protocols (see `parse-csi.ts`). A panel that tells `s` from `S` has to undo that,
   * and Alt-anything is a command rather than a character.
   */
  private typedChar(key: Key): string | undefined {
    if (hasModifier(key.modifiers, MOD_ALT)) return undefined
    return (
      key.text ??
      (hasModifier(key.modifiers, MOD_SHIFT) && key.shiftedChar !== undefined ? key.shiftedChar : key.char)
    )
  }

  /**
   * The character a modal surface (copy mode, Go To, key help) reads: `typedChar`, with a
   * shifted letter upper-cased when the terminal reported only the base key and Shift —
   * herdr's `keybind_help_text_char`, so `V`, `G` and `W` reach copy mode as themselves.
   */
  private modalChar(key: Key): string | undefined {
    const char = key.modifiers === 0 || hasModifier(key.modifiers, MOD_SHIFT) || hasModifier(key.modifiers, MOD_CTRL) ? (key.text ?? (hasModifier(key.modifiers, MOD_SHIFT) && key.shiftedChar !== undefined ? key.shiftedChar : key.char)) : key.char
    if (char !== undefined && key.text === undefined && key.shiftedChar === undefined && hasModifier(key.modifiers, MOD_SHIFT) && /^[a-z]$/u.test(char)) return char.toUpperCase()
    return char
  }

  /**
   * A keystroke as the docked panel wants it.
   *
   * The panel needs more than `(name, char)`: it has text fields *and* chorded
   * toggles, so `Alt-C` has to be distinguishable from a typed `c` and `Ctrl+P` from a
   * typed `p`. `typedChar` deliberately returns nothing under Alt — that is right for
   * a view that only types — so the Alt case reads `key.char` directly.
   */
  private panelKey(key: Key): PanelKey {
    const alt = hasModifier(key.modifiers, MOD_ALT)
    return {
      name: key.name,
      char: alt ? key.char : this.typedChar(key),
      alt,
      ctrl: hasModifier(key.modifiers, MOD_CTRL),
      shift: hasModifier(key.modifiers, MOD_SHIFT)
    }
  }

  /**
   * A view's own key closes the dock when that view is already the one showing —
   * unless the dock does not currently have the keyboard, in which case the key means
   * "come back", not "go away". Pressing `C-b e` while reading a file the tree opened
   * should put you back in the tree, and closing it then would be the opposite.
   */
  private async togglePanel(view: ViewId): Promise<void> {
    if (this.panels !== null && this.panels.active() === view) {
      if (!this.dockFocused) {
        this.focusDock()
        return
      }
      this.closePanels()
      return
    }
    await this.openPanel(view)
  }

  /** Give the dock the keyboard back. */
  private focusDock(): void {
    this.dockFocused = true
    this.requestRender()
  }

  /**
   * The dock has opened something to read: hand the keyboard to it.
   *
   * Called by every dock action that spawns or focuses a pane. The dock stays open —
   * herdr-sidebar's viewer sits beside its tree and this is the nearest thing a single
   * docked column has to that — but the keys now go where the content is.
   */
  private releaseDock(): void {
    if (this.panels === null) return
    this.dockFocused = false
    this.requestRender()
  }

  private async handleKey(key: Key, bytes: Uint8Array): Promise<void> {
    this.cancelDockDrag()
    // herdr: a selection left on screen (`copy_on_select = false`) is copied by Ctrl+C or
    // Cmd+C; any other key clears it and goes on as usual.
    if (this.selection !== null && (this.selection.dragged || this.selection.word)) {
      const copyKey = key.name === 'char' && key.char === 'c' && (hasModifier(key.modifiers, MOD_CTRL) || hasModifier(key.modifiers, MOD_SUPER))
      if (copyKey) {
        await this.copySelection()
        return
      }
      this.selection = null
      this.requestRender()
    }
    // A prompt owns the keyboard while it is open: the point of typing a name is that
    // the letters do not also run commands or reach the pane.
    if (this.prompt !== null) {
      await this.handlePromptKey(key)
      return
    }
    if (this.menu !== null) {
      await this.resolveMenu(this.menu.menu.handleKey(key.name))
      return
    }
    // A confirmation is the most modal thing on screen: it is asked *over* whatever
    // else is open, and it answers first.
    if (this.confirm !== null) {
      await this.resolveConfirm(this.confirm.handleKey(key.name))
      return
    }
    // The picker is modal over the panel that opened it: every printable key is a
    // filter character, so nothing below this can claim one.
    if (this.branches !== null) {
      await this.handleBranchKey(key)
      return
    }
    // A modal owns the keyboard, including the prefix: `C-b` inside settings should
    // not arm a command that acts on the session behind the dialog.
    if (this.settings !== null) {
      // Setting a shortcut: the next keys are the binding, the prefix included.
      if (this.settings.capturing) {
        const input = key.name === 'escape' && key.modifiers === 0
          ? { kind: 'escape' as const }
          : isPrefix(this.keymap, key) ? { kind: 'prefix' as const } : { kind: 'key' as const, key }
        await this.applySettingsOutcome(this.settings.shortcuts.captureKey(input))
        return
      }
      await this.applySettingsOutcome(this.settings.handleKey(key.name, key.char))
      return
    }
    // The Changes overlay is modal over the dock that opened it, and below every
    // dialog above: a confirm raised *from* the overlay still has to answer first.
    if (this.diff !== null) {
      await this.applyDiffOutcome(this.diff.handleKey(key.name, key.char, diffArea(this.cols, this.rows)))
      return
    }
    if (this.worktreeDialog !== null) {
      await this.applyWorktreeOutcome(this.worktreeDialog.handleKey(key.name, this.modalChar(key), (key.modifiers & 4) !== 0))
      this.requestRender()
      return
    }
    if (this.goto !== null) {
      await this.applyGotoOutcome(this.goto.handleKey(key.name, this.modalChar(key), (key.modifiers & 4) !== 0))
      return
    }
    if (this.keyHelp !== null) {
      if (this.keyHelp.handleKey(key.name, this.modalChar(key), (key.modifiers & 4) !== 0) === 'close') this.keyHelp = null
      this.requestRender()
      return
    }
    if (this.copy !== null && this.copy.paneId !== this.state.focusedPaneId) this.copy = null
    // Copy mode keeps the prefix: herdr leaves for prefix mode and comes back after it.
    if (this.copy !== null && !this.prefixArmed && !isPrefix(this.keymap, key)) {
      const outcome = await this.copy.handleKey(key.name, this.modalChar(key), (key.modifiers & 4) !== 0, (key.modifiers & 2) !== 0)
      if (outcome === 'exit') this.copy = null
      this.requestRender()
      return
    }
    if (this.mode === 'resize') {
      await this.handleResizeKey(key)
      return
    }
    if (this.mode === 'navigate') {
      await this.handleNavigateKey(key)
      return
    }
    // The panel owns the keyboard while it is open, for the reason scm.ts gives: `d`
    // discards a file here and is an ordinary keystroke to the shell behind it. The
    // prefix still wins, so `C-b` reaches the multiplexer from inside the panel.
    if (this.panels !== null && this.dockFocused && !this.prefixArmed && !isPrefix(this.keymap, key)) {
      // The container decides what is a view switch, what is a panel gesture, and what
      // belongs to the active view. `1` `2` `3` and `Ctrl+P` are its, not ours.
      await this.applyPanelOutcome(this.panels.handleKey(this.panelKey(key)))
      return
    }
    if (this.prefixArmed) {
      this.prefixArmed = false
      const command = this.keymap.table.resolve(key, 'prefix')
      // Clear the hint before the command runs, so one that sets its own status wins.
      this.status = ''
      if (command === null) {
        this.setStatus(`no binding for ${describeKey(key)}`)
        this.requestRender()
        return
      }
      if (command === 'client.send-prefix') {
        this.sendToFocused(bytes)
        return
      }
      await this.runCommand(command)
      return
    }
    // herdr's popup takes every key; the prefix still arms, so the multiplexer is
    // never out of reach behind a program that will not exit.
    if (this.popupView !== null && this.popupView.sessionId !== null) {
      if (isPrefix(this.keymap, key)) {
        this.prefixArmed = true
        this.requestRender()
        return
      }
      const bytes = encodeKey(key, this.popupView.snapshot?.keyboard ?? LEGACY_PROTOCOL)
      if (bytes.length > 0) this.writeToSession(this.popupView.sessionId, bytes)
      return
    }
    const direct = this.keymap.table.resolve(key, 'direct')
    if (direct !== null) {
      await this.runCommand(direct)
      return
    }
    if (isPrefix(this.keymap, key)) {
      this.prefixArmed = true
      this.requestRender()
      return
    }
    // The character still goes to the pane: it may well have been meant.
    if (this.config.keys.preset === 'simple' && !this.optionHintShown && key.name === 'char' && key.char !== undefined) {
      const hint = optionComposedHint(key.char, process.env, process.platform)
      if (hint !== null) {
        this.optionHintShown = true
        this.setStatus(hint)
      }
    }
    this.sendKeyToFocused(key)
  }

  /**
   * herdr's navigate mode (`input.rs` `handle_navigate_key`): a cursor over the sidebar's
   * workspaces. ↑/↓ (`keys.navigate_workspace_*`) move it and wrap, Enter focuses it,
   * `1`–`9` switch outright, Tab / Shift+Tab cycle panes and leave, ←/→ and
   * `keys.navigate_pane_*` focus panes and stay, Esc or the prefix cancel; any other key
   * resolves through the prefix table, runs, and leaves.
   */
  private async handleNavigateKey(key: Key): Promise<void> {
    if (key.name === 'escape' || isPrefix(this.keymap, key)) {
      this.exitMode()
      return
    }
    if (key.name === 'enter') {
      const target = this.navigateCursor
      this.exitMode()
      if (target !== null && target !== this.state.activeWorkspaceId) await this.call('workspace.focus', { workspaceId: target })
      return
    }
    if (key.name === 'char' && key.modifiers === 0 && key.char !== undefined && /^[1-9]$/u.test(key.char)) {
      if (this.state.workspaceOrder[Number(key.char) - 1] === undefined) return
      this.exitMode()
      await this.runCommand(`workspace.switch:${key.char}`)
      return
    }
    if (key.name === 'tab' || key.name === 'backtab') {
      this.exitMode()
      await this.runCommand(key.name === 'tab' && (key.modifiers & 1) === 0 ? 'pane.focus-next' : 'pane.focus-previous')
      return
    }
    if ((key.name === 'left' || key.name === 'right') && key.modifiers === 0) {
      await this.runCommand(key.name === 'left' ? 'pane.focus-left' : 'pane.focus-right')
      return
    }
    const navigate = this.keymap.navigate.resolve(key, 'direct')
    if (navigate !== null) {
      await this.runCommand(navigate)
      return
    }
    const command = this.keymap.table.resolve(key, 'prefix')
    if (command === null || command.startsWith('pane.focus-')) return
    this.exitMode()
    await this.runCommand(command)
  }

  /** herdr's `move_navigate_workspace`: wraps; with no cursor, starts at the first (or last, going up). */
  private moveNavigateCursor(step: 1 | -1): void {
    const order = this.state.workspaceOrder
    if (order.length === 0) return
    const at = this.navigateCursor === null ? -1 : order.indexOf(this.navigateCursor)
    const next = at < 0 ? (step > 0 ? 0 : order.length - 1) : (at + step + order.length) % order.length
    this.navigateCursor = order[next] ?? null
    this.requestRender()
  }

  /**
   * herdr's resize mode: h/j/k/l and the arrows resize the focused pane (herdr's 0.05
   * step is our `pane.resize`'s own step), Esc / Enter / the `resize_mode` binding again
   * leave, anything else is ignored.
   */
  private async handleResizeKey(key: Key): Promise<void> {
    if (this.resizePrefix) {
      this.resizePrefix = false
      if (this.keymap.table.resolve(key, 'prefix') === 'client.resize-mode') this.exitMode()
      return
    }
    if (key.name === 'escape' || key.name === 'enter') {
      this.exitMode()
      return
    }
    if (isPrefix(this.keymap, key)) {
      this.resizePrefix = true
      return
    }
    if (this.keymap.table.resolve(key, 'direct') === 'client.resize-mode') {
      this.exitMode()
      return
    }
    const char = key.name === 'char' && key.modifiers === 0 ? key.char : undefined
    const direction =
      key.name === 'left' || char === 'h' ? 'left'
        : key.name === 'down' || char === 'j' ? 'down'
          : key.name === 'up' || char === 'k' ? 'up'
            : key.name === 'right' || char === 'l' ? 'right'
              : null
    if (direction !== null) await this.runCommand(`pane.resize-${direction}`)
  }


  /** The cells a pane's program draws into: the inner rect less herdr's scrollbar gutter. */
  private terminalRect(inner: Rect, snapshot: TerminalSnapshot | null): Rect {
    return reservesGutter(this.config.ui.paneScrollbars, inner, snapshot?.buffer === 'alternate') ? { ...inner, width: inner.width - 1 } : inner
  }

  private scrollMetrics(snapshot: TerminalSnapshot, record: PaneRecord, rows: number): ScrollMetrics {
    return { offset: record.scrollOffset, max: snapshot.scrollbackLines, viewport: rows }
  }

  private renderGutter(paneId: string, inner: Rect, term: Rect, snapshot: TerminalSnapshot, record: PaneRecord, focused: boolean): void {
    const track: Rect = { x: term.x + term.width, y: inner.y, width: 1, height: inner.height }
    this.back.fill(track, ' ', DEFAULT_STYLE)
    if (snapshot.scrollbackLines > 0) renderPaneScrollbar(this.back, track, this.scrollMetrics(snapshot, record, inner.height), focused, this.palette)
    this.scrollTracks.set(paneId, track)
  }

  /** Where each pane's scrollbar track was drawn this frame. */
  private readonly scrollTracks = new Map<string, Rect>()

  /** herdr's selection highlight: `selection_bg` over the selected cells. */
  private renderSelection(term: Rect, snapshot: TerminalSnapshot, record: PaneRecord): void {
    const selection = this.selection
    if (selection === null || (!selection.dragged && !selection.word)) return
    const top = snapshot.scrollbackLines - record.scrollOffset
    const [start, end] = orderPoints(selection.anchor, selection.cursor)
    for (let y = 0; y < term.height; y++) {
      const row = top + y
      if (row < start.row || row > end.row) continue
      const from = row === start.row ? start.col : 0
      const to = row === end.row ? end.col : term.width - 1
      for (let x = Math.max(0, from); x <= Math.min(term.width - 1, to); x++) {
        const cell = this.back.get(term.x + x, term.y + y)
        if (cell.width === 0) continue
        this.back.setCell(term.x + x, term.y + y, cell.char, cell.width, this.palette.selection.fg, this.palette.selection.bg, cell.attrs)
      }
    }
  }

  /** Copy the selection (inclusive of its last cell, as herdr's is) and clear it. */
  private async copySelection(): Promise<void> {
    const selection = this.selection
    this.selection = null
    this.requestRender()
    if (selection === null) return
    const [start, end] = orderPoints(selection.anchor, selection.cursor)
    try {
      const read = await this.options.client.call('pane.selection.read', { paneId: selection.paneId, anchor: start, cursor: { row: end.row, col: end.col + 1 } })
      const text = read.text.split('\n').map((line) => line.trimEnd()).join('\n')
      if (text.length > 0) await this.copyText(text)
    } catch (error) {
      this.setStatus(messageOf(error))
    }
  }

  /**
   * herdr's pane mouse: the scrollbar gutter (click jumps, drag scrolls) and text
   * selection in a pane whose program did not ask for the mouse. True when consumed.
   */
  private async handlePaneMouse(mouse: MouseEvent): Promise<boolean> {
    // A thumb drag in progress follows the pointer wherever it goes.
    if (this.scrollDrag !== null) {
      const drag = this.scrollDrag
      if (mouse.kind === 'up') {
        this.scrollDrag = null
        await this.scrollThumbTo(drag.paneId, mouse.row - drag.grab)
        return true
      }
      if (mouse.kind === 'drag') {
        const now = Date.now()
        // herdr sends at most one scroll request every 33 ms, plus a final one on release.
        if (now - drag.sentAt >= 33) {
          drag.sentAt = now
          await this.scrollThumbTo(drag.paneId, mouse.row - drag.grab)
        }
        return true
      }
    }
    if (mouse.kind === 'down' && mouse.button === 'left') {
      for (const [paneId, track] of this.scrollTracks) {
        if (!contains(track, mouse.column, mouse.row)) continue
        const view = this.views.get(paneId)
        const record = paneById(this.state, paneId)
        if (view?.snapshot == null || record === null) return true
        if (paneId !== this.state.focusedPaneId) await this.call('pane.focus', { paneId })
        const metrics = this.scrollMetrics(view.snapshot, record, track.height)
        const thumb = scrollbarThumb(metrics, track.height)
        if (thumb === null) return true
        const rel = mouse.row - track.y
        // On the thumb: drag keeps the grab point under the pointer. Elsewhere: jump so the
        // thumb is centred on the click.
        const grab = rel >= thumb.top && rel < thumb.top + thumb.len ? rel - thumb.top : Math.floor(thumb.len / 2)
        this.scrollDrag = { paneId, grab, sentAt: Date.now() }
        if (!(rel >= thumb.top && rel < thumb.top + thumb.len)) await this.scrollThumbTo(paneId, mouse.row - grab)
        return true
      }
    }

    // Text selection continues while dragging, wherever the pointer is.
    const selection = this.selection
    if (selection !== null && (mouse.kind === 'drag' || mouse.kind === 'up')) {
      const point = this.cellAt(selection.paneId, mouse.column, mouse.row, true)
      if (point !== null && mouse.kind === 'drag') {
        if (point.row !== selection.cursor.row || point.col !== selection.cursor.col) selection.dragged = true
        selection.cursor = point
        if (point.edge !== 0) this.scrollPane(selection.paneId, point.edge < 0 ? 'scrollup' : 'scrolldown')
        this.requestRender()
        return true
      }
      if (mouse.kind === 'up') {
        if (selection.dragged || selection.word) {
          if (this.config.ui.copyOnSelect) await this.copySelection()
        } else this.selection = null
        this.requestRender()
        return true
      }
    }
    // herdr: Ctrl+click opens an http(s) link; anything else goes on to the pane.
    if (mouse.kind === 'down' && mouse.button === 'left' && hasModifier(mouse.modifiers, MOD_CTRL)) {
      const link = await this.linkAt(mouse.column, mouse.row)
      if (link !== null && /^https?:\/\//iu.test(link.url)) {
        openUrl(link.url)
        return true
      }
      return false
    }
    if (mouse.kind === 'down' && mouse.button === 'left' && mouse.modifiers === 0) {
      const target = this.visiblePanes().find((entry) => contains(innerOf(entry.rect), mouse.column, mouse.row))
      if (target === undefined) return false
      const view = this.views.get(target.paneId)
      if ((view?.snapshot?.keyboard?.mouseTracking ?? 'none') !== 'none') return false
      const point = this.cellAt(target.paneId, mouse.column, mouse.row, false)
      if (point === null) return false
      this.releaseDock()
      if (target.paneId !== this.state.focusedPaneId) await this.call('pane.focus', { paneId: target.paneId })
      const previous = this.lastPress
      const now = Date.now()
      this.lastPress = { paneId: target.paneId, at: now, column: mouse.column, row: mouse.row }
      const double = previous !== null && previous.paneId === target.paneId && now - previous.at <= 350 && Math.abs(previous.column - mouse.column) <= 1 && Math.abs(previous.row - mouse.row) <= 1
      if (double) {
        this.lastPress = null
        try {
          const read = await this.options.client.call('pane.selection.read', { paneId: target.paneId, anchor: { row: point.row, col: 0 }, cursor: { row: point.row, col: 100_000 } })
          const bounds = wordBoundsAt(read.text, point.col)
          if (bounds !== null) {
            this.selection = { paneId: target.paneId, anchor: { row: point.row, col: bounds[0] }, cursor: { row: point.row, col: bounds[1] - 1 }, dragged: false, word: true }
            this.requestRender()
            return true
          }
        } catch {
          // A failed read is a click.
        }
      }
      this.selection = { paneId: target.paneId, anchor: { row: point.row, col: point.col }, cursor: { row: point.row, col: point.col }, dragged: false, word: false }
      return true
    }
    return false
  }

  /** The absolute cell under the pointer in a pane; `clamp` pins it inside, `edge` says past top (-1) or bottom (1). */
  private cellAt(paneId: string, column: number, row: number, clamp: boolean): { row: number; col: number; edge: number } | null {
    const entry = this.visiblePanes().find((candidate) => candidate.paneId === paneId)
    const view = this.views.get(paneId)
    const record = paneById(this.state, paneId)
    if (entry === undefined || view?.snapshot == null || record === null) return null
    const term = this.terminalRect(this.paneBorders() ? innerOf(entry.rect) : entry.rect, view.snapshot)
    if (!clamp && !contains(term, column, row)) return null
    const edge = row < term.y ? -1 : row >= term.y + term.height ? 1 : 0
    const y = Math.max(0, Math.min(term.height - 1, row - term.y))
    const x = Math.max(0, Math.min(term.width - 1, column - term.x))
    return { row: view.snapshot.scrollbackLines - record.scrollOffset + y, col: x, edge }
  }

  /** Scroll so the thumb's top sits on screen row `thumbTop`. */
  private async scrollThumbTo(paneId: string, thumbTop: number): Promise<void> {
    const track = this.scrollTracks.get(paneId)
    const view = this.views.get(paneId)
    const record = paneById(this.state, paneId)
    if (track === undefined || view?.snapshot == null || record === null) return
    const offset = offsetFromThumbTop(this.scrollMetrics(view.snapshot, record, track.height), track.height, thumbTop - track.y)
    if (offset !== record.scrollOffset) await this.call('pane.scroll', { paneId, offsetFromBottom: offset })
  }

  /** What copy mode needs to know about its pane: the snapshot's history and the record's scroll. */
  private copyMetrics(paneId: string): CopyMetrics | null {
    const view = this.views.get(paneId)
    const record = paneById(this.state, paneId)
    if (view === undefined || view.snapshot === null || record === null) return null
    const snapshot = view.snapshot
    return {
      scrollback: snapshot.scrollbackLines,
      offset: record.scrollOffset,
      rows: view.rows,
      cols: view.cols,
      cursor: { x: snapshot.cursor.x, y: snapshot.cursor.y, visible: snapshot.cursor.visible }
    }
  }

  private copyHost(paneId: string): CopyHost {
    return {
      call: async <T,>(method: string, params: Record<string, unknown>): Promise<T | null> => {
        try {
          const result = (await this.options.client.call(method as never, params as never)) as T
          if (method === 'pane.scroll') await this.refreshState()
          return result
        } catch (error) {
          this.setStatus(messageOf(error))
          return null
        }
      },
      metrics: () => this.copyMetrics(paneId),
      copy: (text) => this.copyText(text)
    }
  }

  /** herdr's clipboard write plus its `● copied to clipboard` toast (status line until the toast slice). */
  private async copyText(text: string): Promise<void> {
    const result = await writeClipboard(this.options.write, text)
    if (result.ok && this.config.toast.clipboardEnabled) {
      this.clipboardToastUntil = Date.now() + CLIPBOARD_TOAST_MS
      this.scheduleToastRedraw()
    }
    this.requestRender()
  }

  /** Go To's answer: herdr focuses the pane (or workspace) and closes. */
  private async applyGotoOutcome(outcome: GotoOutcome): Promise<void> {
    if (outcome.kind === 'close') this.goto = null
    else if (outcome.kind === 'pane') {
      this.goto = null
      await this.call('pane.focus', { paneId: outcome.id })
    } else if (outcome.kind === 'workspace') {
      this.goto = null
      await this.call('workspace.focus', { workspaceId: outcome.id })
    }
    this.requestRender()
  }

  private exitMode(): void {
    this.mode = null
    this.navigateCursor = null
    this.resizePrefix = false
    this.requestRender()
  }

  /**
   * Encode a key for the focused pane, using that pane's protocol.
   *
   * The protocol comes off the pane's own snapshot, so two panes running different
   * programs get different bytes for the same keystroke. A pane with no snapshot yet
   * gets the legacy encoding, which is what it would have negotiated away from anyway.
   */
  private sendKeyToFocused(key: Key): void {
    const target = this.focusedView()
    if (!target) return
    const bytes = encodeKey(key, target.view.snapshot?.keyboard ?? LEGACY_PROTOCOL)
    if (bytes.length === 0) return
    this.writeToSession(target.view.sessionId, bytes)
  }

  private focusedView(): { paneId: string; view: PaneView } | null {
    const paneId = this.state.focusedPaneId
    if (paneId === null) return null
    const view = this.views.get(paneId)
    if (!view || view.sessionId === null) return null
    const record = paneById(this.state, paneId)
    if (record?.exited === true) return null
    return { paneId, view }
  }

  /**
   * Click to focus; forward to the pane when it asked for mouse reports.
   *
   * A click outside the panes is chrome: the sidebar selects a workspace or a tab, the
   * tab bar selects a tab. A wheel event in a pane that never enabled mouse tracking
   * scrolls that pane's history instead of being dropped, which is what a user expects
   * from a multiplexer and what `pane.scroll` is for.
   */
  private async handleMouse(mouse: MouseEvent): Promise<void> {
    // herdr: a left click on the visible notification card opens its target.
    if (mouse.kind === 'down' && this.toastRect !== null && contains(this.toastRect, mouse.column, mouse.row) && this.toasts.current() !== null) {
      await this.openNotificationTarget()
      return
    }
    // Over the popup, the pointer belongs to it and to nothing underneath.
    const popupBox = this.popupGeometry()
    if (popupBox !== null && contains(popupBox.outer, mouse.column, mouse.row) && this.prompt === null && this.menu === null && this.confirm === null && this.settings === null) return
    if (this.prompt !== null) {
      if (mouse.kind !== 'down') return
      const area = promptArea(this.cols, this.rows)
      if (!contains(area, mouse.column, mouse.row)) {
        // Outside cancels, matching the confirm dialog: a click elsewhere on the
        // screen is not an edit anyone meant to commit.
        await this.resolvePrompt({ kind: 'cancelled' })
        return
      }
      await this.resolvePrompt(this.prompt.dialog.handleClick(mouse.column, mouse.row, area))
      return
    }
    if (this.menu !== null) {
      if (mouse.kind !== 'down') return
      const area = this.menu.menu.area(this.cols, this.rows)
      await this.resolveMenu(
        contains(area, mouse.column, mouse.row)
          ? this.menu.menu.handleClick(mouse.column, mouse.row, area)
          : { kind: 'cancelled' }
      )
      return
    }
    if (this.confirm !== null) {
      if (mouse.kind !== 'down') return
      const area = confirmArea(this.cols, this.rows)
      // Outside cancels. For a destructive question the safe answer is the one a
      // stray click should give.
      if (!contains(area, mouse.column, mouse.row)) {
        await this.resolveConfirm('cancelled')
        return
      }
      await this.resolveConfirm(this.confirm.handleClick(mouse.column, mouse.row, area))
      return
    }
    if (this.diff !== null) {
      const area = diffArea(this.cols, this.rows)
      if (mouse.kind === 'scrollup' || mouse.kind === 'scrolldown') {
        this.diff.scrollBy(mouse.kind === 'scrollup' ? -3 : 3, area)
        this.requestRender()
        return
      }
      if (mouse.kind !== 'down') return
      await this.applyDiffOutcome(this.diff.handleClick(mouse.column, mouse.row, area))
      return
    }
    if (this.worktreeDialog !== null) {
      if (mouse.kind === 'down') {
        await this.applyWorktreeOutcome(this.worktreeDialog.handleClick(mouse.column, mouse.row))
        this.requestRender()
      }
      return
    }
    if (this.goto !== null) {
      if (mouse.kind === 'scrollup' || mouse.kind === 'scrolldown') {
        this.goto.scrollBy(mouse.kind === 'scrollup' ? -1 : 1)
        this.requestRender()
      } else if (mouse.kind === 'down') await this.applyGotoOutcome(this.goto.handleClick(mouse.row, this.cols, this.rows))
      return
    }
    if (this.keyHelp !== null) {
      if (mouse.kind === 'scrollup' || mouse.kind === 'scrolldown') this.keyHelp.scrollBy(mouse.kind === 'scrollup' ? -3 : 3)
      else if (mouse.kind === 'down') {
        const area = this.keyHelp.area(this.cols, this.rows)
        if (area === null || !contains(area, mouse.column, mouse.row)) this.keyHelp = null
      }
      this.requestRender()
      return
    }
    // The dialog swallows every mouse event while it is open, inside its bounds or
    // not: a click that fell through to a pane behind a modal is a click nobody meant.
    if (this.settings !== null) {
      if (mouse.kind !== 'down') return
      const area = settingsArea(this.cols, this.rows)
      if (!contains(area, mouse.column, mouse.row)) {
        this.settings = null
        this.requestRender()
        return
      }
      await this.applySettingsOutcome(
        this.settings.handleClick(mouse.column, mouse.row, {
          x: area.x + 1,
          y: area.y + 1,
          width: area.width - 2,
          height: area.height - 2
        })
      )
      return
    }
    if (this.branches !== null) {
      const area = this.branches.area(this.cols, this.rows)
      if (mouse.kind === 'scrollup' || mouse.kind === 'scrolldown') return
      if (mouse.kind !== 'down') return
      if (!contains(area, mouse.column, mouse.row)) {
        this.branches = null
        this.requestRender()
        return
      }
      await this.applyBranchOutcome(this.branches.handleClick(mouse.column, mouse.row, area))
      return
    }
    if (this.handleSidebarDrag(mouse)) return
    if (this.handlePreviewDrag(mouse)) return
    if (await this.handleRowDrag(mouse)) return
    if (await this.handleDivider(mouse)) return
    if (await this.handlePanelClick(mouse)) return
    if (this.trackHover(mouse)) return
    if (await this.handlePaneButton(mouse)) return
    if (await this.handleChromeButtons(mouse)) return
    if (await this.handleChromeClick(mouse)) return

    if (await this.handlePaneMouse(mouse)) return
    const target = this.visiblePanes().find((entry) => contains(innerOf(entry.rect), mouse.column, mouse.row))
    if (!target) return
    const view = this.views.get(target.paneId)
    if (!view) return
    const record = paneById(this.state, target.paneId)
    if (record === null || record.exited) return

    if (mouse.kind === 'down') {
      // Clicking a pane is asking to type in it, whatever the dock was doing.
      this.releaseDock()
      if (target.paneId !== this.state.focusedPaneId) await this.call('pane.focus', { paneId: target.paneId })
    }

    const tracking = view.snapshot?.keyboard?.mouseTracking ?? 'none'
    if (tracking === 'none') {
      if (mouse.kind === 'scrollup' || mouse.kind === 'scrolldown') this.scrollPane(target.paneId, mouse.kind)
      return
    }
    // x10 tracking is press-only; anything else would be reports the program cannot read.
    if (tracking === 'x10' && mouse.kind !== 'down') return
    // vt200 reports presses and releases but not motion.
    if (tracking === 'vt200' && (mouse.kind === 'drag' || mouse.kind === 'move')) return
    // Only mode 1003 asks for motion with no button held.
    if (tracking === 'drag' && mouse.kind === 'move') return

    const inner = innerOf(target.rect)
    const encoded = encodeMouse({ ...mouse, column: mouse.column - inner.x, row: mouse.row - inner.y })
    if (!encoded) return
    // To the pane the coordinates were translated for, not to whichever pane has focus:
    // a drag that wanders out of the pane it started in would otherwise deliver another
    // pane's coordinates to the focused one.
    this.writeToSession(view.sessionId, encoded)
  }

  /** The sidebar's top-level entries, in order, with the rows each one spans. */
  private sidebarBlocks(): { workspaceId: string; members: string[]; top: number; bottom: number }[] {
    const entries = worktreeEntries(orderedWorkspaces(this.state), this.worktreeGroups, this.collapsedGroups, this.state.activeWorkspaceId)
    const rows = new Map<string, number[]>()
    for (const [row, id] of this.hits.workspaceRows) rows.set(id, [...(rows.get(id) ?? []), row])
    const blocks: { workspaceId: string; members: string[]; top: number; bottom: number }[] = []
    for (const entry of entries) {
      const span = rows.get(entry.workspace.workspaceId) ?? []
      if (span.length === 0) continue
      const top = Math.min(...span)
      const bottom = Math.max(...span)
      const last = blocks.at(-1)
      if (entry.indented && last !== undefined) {
        last.bottom = Math.max(last.bottom, bottom)
        continue
      }
      // A group moves whole, its collapsed (undrawn) children included.
      const key = entry.toggle?.key
      const members = key === undefined
        ? [entry.workspace.workspaceId]
        : this.state.workspaceOrder.filter((id) => this.worktreeGroups[id]?.key === key)
      blocks.push({ workspaceId: entry.workspace.workspaceId, members, top, bottom })
    }
    return blocks
  }

  /**
   * herdr's sidebar drag: press a top-level workspace row, drag, release. The press
   * still focuses the workspace (the click handler below does that); only movement
   * makes it a drag. A child checkout is not draggable on its own — it lives under its
   * repo.
   */
  private async handleRowDrag(mouse: MouseEvent): Promise<boolean> {
    const drag = this.rowDrag
    if (drag === null) {
      if (mouse.kind !== 'down' || mouse.button !== 'left' || this.sidebarMode !== 'full') return false
      const id = this.hits.workspaceRows.get(mouse.row)
      if (id === undefined || this.hits.groupToggles.some((toggle) => toggle.y === mouse.row && mouse.column === toggle.x)) return false
      if (this.sidebarBlocks().some((block) => block.workspaceId === id)) {
        this.rowDrag = { workspaceId: id, moved: false, before: undefined, line: -1 }
      }
      return false
    }
    if (mouse.kind === 'drag') {
      const blocks = this.sidebarBlocks()
      let index = blocks.findIndex((block) => mouse.row <= Math.floor((block.top + block.bottom) / 2))
      if (index < 0) index = blocks.length
      const before = blocks[index]
      drag.moved = true
      drag.before = before?.workspaceId
      drag.line = before !== undefined ? before.top - 1 : (blocks.at(-1)?.bottom ?? mouse.row) + 1
      this.requestRender()
      return true
    }
    if (mouse.kind === 'up') {
      this.rowDrag = null
      if (!drag.moved) return true
      this.requestRender()
      const block = this.sidebarBlocks().find((entry) => entry.workspaceId === drag.workspaceId)
      if (block === undefined || (drag.before !== undefined && block.members.includes(drag.before))) return true
      if (block.members.length > 1) {
        await this.call('workspace.move_block', {
          workspaceIds: block.members,
          ...(drag.before === undefined ? {} : { beforeWorkspaceId: drag.before })
        })
      } else {
        const rest = this.state.workspaceOrder.filter((id) => id !== drag.workspaceId)
        const insertIndex = drag.before === undefined ? rest.length : rest.indexOf(drag.before)
        await this.call('workspace.move', { workspaceId: drag.workspaceId, insertIndex })
      }
      return true
    }
    return mouse.kind !== 'move'
  }

  /**
   * Follow the pointer over the sidebar, and redraw only when the row changes.
   *
   * Returns true for a bare motion event, which ends the event's journey here: a move
   * with no button held is not a click and must never reach a pane, or every pointer
   * sweep across the window would be typed at whatever program is under it.
   *
   * The `hoverRow !== row` guard is the whole reason this is affordable. Mode 1003
   * reports every *cell* the pointer crosses, so a sweep down the sidebar is dozens of
   * events for a handful of row changes; redrawing per event would spend a frame on
   * each one.
   */
  private trackHover(mouse: MouseEvent): boolean {
    if (mouse.kind !== 'move') return false
    if (!this.config.general.mouseHover) return true
    // The raw pointer, because two different things read it: the sidebar wants the
    // row (and only when the pointer is actually over the sidebar), and the pane
    // buttons want the exact cell.
    const before = { sidebar: this.sidebarHoverRow(), button: this.hoveredButtonKey() }
    this.hoverRow = mouse.row
    this.hoverColumn = mouse.column

    // Mode 1003 reports every cell the pointer crosses, so the guard is on what would
    // actually be drawn differently — not on the pointer having moved. A sweep along
    // one sidebar row, or across a pane's middle, redraws nothing.
    const after = { sidebar: this.sidebarHoverRow(), button: this.hoveredButtonKey() }
    if (before.sidebar !== after.sidebar || before.button !== after.button) this.requestRender()
    void this.trackLinkHover(mouse)
    return true
  }

  /** herdr's link hover: with Ctrl held, the link under the pointer is underlined. */
  private async trackLinkHover(mouse: MouseEvent): Promise<void> {
    const cell = `${mouse.column},${mouse.row}`
    if (!hasModifier(mouse.modifiers, MOD_CTRL)) {
      this.linkHoverCell = ''
      if (this.linkHover !== null) {
        this.linkHover = null
        this.requestRender()
      }
      return
    }
    if (cell === this.linkHoverCell) return
    this.linkHoverCell = cell
    const found = await this.linkAt(mouse.column, mouse.row)
    if (this.linkHoverCell !== cell) return
    const next = found === null || found.range === null ? null : { paneId: found.paneId, y: mouse.row, x0: found.term.x + found.range.start.col, x1: found.term.x + found.range.end.col }
    if (JSON.stringify(next) !== JSON.stringify(this.linkHover)) {
      this.linkHover = next
      this.requestRender()
    }
  }

  /** The link under a screen cell, through the daemon's `pane.link.activate`. */
  private async linkAt(column: number, row: number): Promise<{ paneId: string; url: string; range: { start: { col: number }; end: { col: number } } | null; term: Rect } | null> {
    const entry = this.visiblePanes().find((candidate) => contains(innerOf(candidate.rect), column, row))
    if (entry === undefined) return null
    const view = this.views.get(entry.paneId)
    const term = this.terminalRect(this.paneBorders() ? innerOf(entry.rect) : entry.rect, view?.snapshot ?? null)
    if (!contains(term, column, row)) return null
    try {
      const result = await this.options.client.call('pane.link.activate', { paneId: entry.paneId, viewportRow: row - term.y, col: column - term.x })
      return result.url === null ? null : { paneId: entry.paneId, url: result.url, range: result.range, term }
    } catch {
      return null
    }
  }

  /** The sidebar's hovered row, or -1 when the pointer is elsewhere. */
  private sidebarHoverRow(): number {
    const sidebar = this.sidebarArea()
    if (sidebar === null || this.hoverRow < 0 || this.hoverColumn < 0) return -1
    return contains(sidebar, this.hoverColumn, this.hoverRow) ? this.hoverRow : -1
  }

  /** Identifies the pane button under the pointer, for change detection. */
  private hoveredButtonKey(): string | null {
    const button = this.hits.paneButtons.find(
      (entry) => this.hoverRow === entry.y && this.hoverColumn >= entry.x && this.hoverColumn < entry.end
    )
    return button === null || button === undefined ? null : `${button.paneId}:${button.action}`
  }

  /**
   * Every binding, spelled for a human.
   *
   * Built from the live config rather than a hardcoded list, so a user who rebound
   * their prefix sees *their* keys. Prefix bindings are shown as "Ctrl+B then %",
   * because that two-step is the thing newcomers do not know and a list that wrote
   * `C-b %` would assume they already did.
   */
  /**
   * The shortcuts page's rows: every herdr action a key can be set for (navigate mode's
   * keys and the 1..9 families are left to the config file), named as herdr names them.
   */
  private shortcutRows(): ShortcutRow[] {
    const keymap = resolveKeymap(this.config)
    return Object.entries(HERDR_KEY_ACTIONS)
      .filter(([, action]) => action.kind === undefined && action.command !== null)
      .map(([action]) => ({
        action,
        label: action.replaceAll('_', ' '),
        keys: labelsFor(keymap, action),
        userSet: this.config.keys.actions[action] !== undefined
      }))
  }

  /**
   * What setting `action` to `binding` would collide with, in herdr's own words: the
   * keymap is resolved with the change in place, so this is the rule that will apply
   * once it is saved, not a guess at it.
   */
  private shortcutClash(action: string, binding: string): string | null {
    const field = `keys.${action}`
    const next: Config = {
      ...this.config,
      keys: { ...this.config.keys, actions: { ...this.config.keys.actions, [action]: [binding] } }
    }
    const before = resolveKeymap(this.config)
    const after = resolveKeymap(next)
    const known = new Set(before.problems.map((problem) => problem.message))
    const fresh = after.problems.find((problem) => !known.has(problem.message))
    if (fresh !== undefined) return fresh.message
    for (const mine of after.entries.filter((entry) => entry.field === field)) {
      const taken = before.entries.find((entry) => entry.field !== field && entry.dispatch === mine.dispatch &&
        canonicalChord(entry.chord) === canonicalChord(mine.chord))
      if (taken !== undefined) {
        const owner = taken.field.startsWith('keys.') ? taken.field.slice('keys.'.length).replaceAll('_', ' ') : taken.field
        return `takes ${mine.label} from ${owner}`
      }
    }
    return null
  }

  /** Ask before something destructive, then do it. */
  private askConfirm(title: string, detail: string, confirm: () => Promise<void>): void {
    this.confirm = new ConfirmDialog({ title, detail, confirm })
    this.requestRender()
  }

  private async resolveConfirm(outcome: ConfirmOutcome): Promise<void> {
    if (outcome === 'pending') return
    const dialog = this.confirm
    this.confirm = null
    this.requestRender()
    if (outcome === 'confirmed' && dialog !== null) await dialog.request.confirm()
  }

  /** How many panes a workspace holds, for the confirmation's detail line. */
  private paneCountOf(workspaceId: string): number {
    return panesOf(this.state, workspaceId).length
  }

  /** Carry out what the settings dialog asked for. */
  private async applySettingsOutcome(outcome: SettingsOutcome): Promise<void> {
    switch (outcome.kind) {
      case 'none':
        return
      case 'close':
        this.settings = null
        this.requestRender()
        return
      case 'redraw':
        this.requestRender()
        return
      case 'apply-theme': {
        // Written to the config file and reloaded, so the choice survives a restart.
        // The daemon owns the file; the client only asks.
        const result = (await this.call('config.set_theme', { theme: outcome.theme })) as {
          config?: Config
        } | null
        if (result?.config !== undefined) this.applyConfig(result.config, [], [])
        this.settings = null
        this.setStatus(`theme: ${outcome.theme}`)
        this.requestRender()
        return
      }
      case 'toggle-sound': {
        const result = (await this.call('config.set', { path: outcome.path, value: outcome.value })) as {
          config?: Config
        } | null
        if (result?.config !== undefined) {
          this.applyConfig(result.config, [], [])
          if (this.settings !== null) this.settings.sound = { ...result.config.sound }
        }
        this.requestRender()
        return
      }
      case 'save-shortcut':
      case 'reset-shortcut': {
        const value = outcome.kind === 'save-shortcut' ? outcome.binding : null
        const result = (await this.call('config.set', { path: `keys.${outcome.action}`, value })) as {
          config?: Config
        } | null
        if (result?.config !== undefined) {
          this.applyConfig(result.config, [], [])
          if (this.settings !== null) this.settings.shortcuts.rows = this.shortcutRows()
          const keys = labelsFor(resolveKeymap(result.config), outcome.action)
          this.setStatus(`${outcome.action.replaceAll('_', ' ')}: ${keys}${value === null ? ' (default)' : ''}`)
        } else {
          this.setStatus(`could not save ${outcome.action.replaceAll('_', ' ')}`)
        }
        this.requestRender()
        return
      }
      case 'set-toast-delivery': {
        const result = (await this.call('config.set', { path: 'ui.toast.delivery', value: outcome.value })) as {
          config?: Config
        } | null
        if (result?.config !== undefined) {
          this.applyConfig(result.config, [], [])
          if (this.settings !== null) this.settings.toastDelivery = result.config.toast.delivery
        }
        this.requestRender()
        return
      }
      case 'set-claude-mods': {
        const dialog = this.settings
        const apply = async (): Promise<void> => {
          const status = await this.call('claudeMods.set', {
            workspaceId: outcome.workspaceId, enabled: outcome.enabled
          }) as ClaudeModsStatus | null
          if (status !== null && this.settings === dialog && dialog !== null) dialog.claudeMods = status
          this.setStatus(status === null ? 'Claude mod setting failed' : `${status.detail} Open a new pane to apply.`)
          this.requestRender()
        }
        if (outcome.enabled) {
          this.askConfirm('Enable both Claude mods for this workspace?',
            'Reads Claude config; masking can miss secrets.', apply)
        } else {
          await apply()
        }
        return
      }
      case 'install-integration': {
        const installed = (await this.call('integration.install', {
          agents: [outcome.agent]
        })) as IntegrationInstallResult | null
        const first = installed?.outcomes[0]
        this.setStatus(first === undefined ? 'nothing installed' : `${first.agent}: ${first.result}`)
        // Re-read rather than assume: install reports what it did, `list` reports
        // what is now true, and the dialog shows the latter.
        const listed = (await this.call('integration.list', {})) as IntegrationListResult | null
        if (listed !== null && this.settings !== null) this.settings.integrations = listed.integrations
        this.requestRender()
        return
      }
    }
  }

  /** Open the rename dialog for a workspace or a tab. */
  /**
   * Ask for a name, then create the tab.
   *
   * The number the new tab is about to get is seeded into the field, so pressing enter
   * immediately is the same as the old behaviour of creating one unnamed — the answer
   * is already correct and the dialog costs one keystroke to dismiss.
   */
  private openNewTabPrompt(): void {
    const workspace = activeWorkspace(this.state)
    if (workspace === null) return
    // herdr's `ui.prompt_new_tab_name`: off creates the tab straight away.
    if (!this.config.ui.promptNewTabName) {
      void this.call('tab.create', { focus: true })
      return
    }
    const highest = tabsOf(this.state, workspace.workspaceId).reduce(
      (best, tab) => Math.max(best, tab.number),
      0
    )
    const next = `${highest + 1}`
    this.prompt = { dialog: new PromptDialog('new tab', next), kind: 'new-tab', id: next }
    this.requestRender()
  }

  /** herdr's `ui.prompt_new_workspace_name`: ask for the name first, or create directly. */
  private async createWorkspaceInteractive(): Promise<void> {
    if (!this.config.ui.promptNewWorkspaceName) {
      await this.call('workspace.create', { focus: true })
      return
    }
    this.prompt = { dialog: new PromptDialog('new workspace', ''), kind: 'new-workspace', id: '' }
    this.requestRender()
  }

  /**
   * Close a workspace, asking first unless herdr's `ui.confirm_close` is off.
   */
  private closeWorkspaceInteractive(workspaceId: string): void {
    const target = workspaceById(this.state, workspaceId)
    const close = async (): Promise<void> => {
      await this.call('workspace.close', { workspaceId })
    }
    if (!this.config.ui.confirmClose) {
      void close()
      return
    }
    const count = this.paneCountOf(workspaceId)
    this.askConfirm(
      'Close workspace?',
      `${target === null ? 'workspace' : workspaceTitle(target)} — ${count} pane${count === 1 ? '' : 's'}`,
      close
    )
  }

  /**
   * Rename the focused pane.
   *
   * The focused one rather than a neighbour of whatever was clicked, because a divider
   * grip sits *between* two panes and belongs to neither. herdr makes the same choice
   * for `prefix+shift+p`, and the focused pane is the one the border already highlights.
   */
  private renameFocusedPane(): void {
    const pane = paneById(this.state, this.state.focusedPaneId)
    if (pane === null) return
    // The placeholder, not `paneTitle`: seeding the field with the program's own OSC
    // title would make every rename start by deleting text the user never typed.
    const current = pane.label !== null && pane.label.length > 0 ? pane.label : ''
    this.openRename('pane', pane.paneId, current)
  }

  private openRename(kind: 'workspace' | 'tab' | 'pane', id: string, current: string): void {
    this.prompt = { dialog: new PromptDialog(`rename ${kind}`, current), kind, id }
    this.requestRender()
  }

  /**
   * Keys while the rename dialog is open.
   *
   * The text a keystroke produced is the layout's answer and beats anything
   * reconstructed here — on a French layout `Shift+2` is `é`. Failing that, `char` is
   * the *unshifted* codepoint (phase 3's `parseChord` note), so a held Shift needs
   * `shiftedChar`.
   */
  private async handlePromptKey(key: Key): Promise<void> {
    const prompt = this.prompt
    if (prompt === null) return
    const outcome = prompt.dialog.handleKey(
      key.name,
      this.typedChar(key),
      hasModifier(key.modifiers, MOD_CTRL)
    )
    await this.resolvePrompt(outcome)
  }

  /** The picker is a text field, so it reads modifiers the way the prompt does. */
  private async handleBranchKey(key: Key): Promise<void> {
    const picker = this.branches
    if (picker === null) return
    await this.applyBranchOutcome(
      picker.handleKey(key.name, this.typedChar(key), hasModifier(key.modifiers, MOD_CTRL))
    )
  }

  private async resolvePrompt(outcome: PromptOutcome): Promise<void> {
    const prompt = this.prompt
    if (prompt === null || outcome.kind === 'pending') {
      this.requestRender()
      return
    }
    this.prompt = null
    this.requestRender()
    // Cancelling a `new-tab` prompt creates nothing. That is the whole reason the tab
    // is made here and not before the dialog opens: an escape must leave no trace.
    if (outcome.kind === 'cancelled') return
    if (prompt.kind === 'commit') {
      await this.callScm('git.commit', { paneId: prompt.id, message: outcome.value })
      return
    }
    if (prompt.kind === 'new-tab') {
      // An unchanged or empty answer means "no label", so the tab falls back to its
      // number — which is exactly what the field was showing as a placeholder.
      const label = outcome.value === prompt.id ? '' : outcome.value
      await this.call('tab.create', { focus: true, ...(label === '' ? {} : { label }) })
      return
    }
    if (prompt.kind === 'new-workspace') {
      await this.call('workspace.create', { focus: true, ...(outcome.value.trim() === '' ? {} : { label: outcome.value }) })
      return
    }
    // An empty name *clears* it rather than setting an empty one, which is how the
    // default numbering comes back.
    if (prompt.kind === 'workspace') {
      await this.call('workspace.rename', { workspaceId: prompt.id, label: outcome.value })
    } else if (prompt.kind === 'pane') {
      await this.call('pane.rename', { paneId: prompt.id, label: outcome.value })
    } else {
      await this.call('tab.rename', { tabId: prompt.id, label: outcome.value })
    }
  }

  /** Carry out a popup-menu choice. */
  private async resolveMenu(result: MenuOutcome): Promise<void> {
    if (result.kind === 'pending') {
      this.requestRender()
      return
    }
    const open = this.menu
    this.menu = null
    this.requestRender()
    if (result.kind === 'cancelled' || open === null) return
    await open.choose(result.id)
  }

  /**
   * The `menu` entry in the sidebar: everything that acts on the *session* rather
   * than on one workspace.
   *
   * `stop server` is here because there was no way to do it from inside the program
   * at all — detaching leaves the daemon running by design, and the only cure was
   * `leap-chorus kill-server` from another shell. A thing you can start from the UI
   * should be stoppable from the UI.
   */
  /**
   * The key a command is bound to, spelled for a menu (`C-b g`), or '' when unbound.
   * Menus show it so that a mouse user learns the key by using the menu.
   */
  private keyFor(command: string): string {
    const entry = resolveKeymap(this.config).entries.find((candidate) => candidate.command === command)
    if (entry === undefined) return ''
    const prefix = prefixChords(this.config)[0] ?? 'C-b'
    // `S-g` reads as `G`: what the user actually types.
    const chord = entry.chord.replace(/^S-([a-z])$/, (_, letter: string) => letter.toUpperCase())
    return entry.dispatch === 'prefix' ? `${prefix} ${chord}` : chord
  }

  /** A menu label with its key right-aligned in a fixed column. */
  private menuLabel(label: string, command: string): string {
    const key = this.keyFor(command)
    return key.length === 0 ? label : `${label.padEnd(20)}${key}`
  }

  private openAppMenu(column: number, row: number): void {
    this.menu = {
      menu: new ContextMenu(
        [
          { label: this.menuLabel('find a pane…', 'client.goto'), id: 'goto' },
          { label: this.menuLabel('search scrollback…', 'client.copy-mode'), id: 'search' },
          { label: this.menuLabel('keybinds', 'client.key-help'), id: 'keybinds' },
          { label: this.menuLabel('resize panes', 'client.resize-mode'), id: 'resize' },
          { label: this.menuLabel('new worktree…', 'client.new-worktree'), id: 'new-worktree' },
          { label: this.menuLabel('open worktree…', 'client.open-worktree'), id: 'open-worktree' },
          { label: this.menuLabel('remove worktree…', 'client.remove-worktree'), id: 'remove-worktree' },
          { label: 'settings', id: 'settings' },
          { label: 'reload config', id: 'reload' },
          { label: 'detach', id: 'detach' },
          { label: 'stop server', id: 'stop' }
        ],
        { column, row }
      ),
      choose: async (id) => {
        switch (id) {
          case 'settings':
            await this.runCommand('client.settings')
            if (this.settings !== null) this.settings.section = 'theme'
            this.requestRender()
            return
          case 'keybinds':
            await this.runCommand('client.key-help')
            return
          case 'goto':
            await this.runCommand('client.goto')
            return
          case 'search':
            await this.runCommand('client.copy-mode')
            if (this.copy !== null) this.copy.prompt = { direction: 'forward', text: '' }
            this.requestRender()
            return
          case 'resize':
            await this.runCommand('client.resize-mode')
            return
          case 'new-worktree':
          case 'open-worktree':
          case 'remove-worktree':
            await this.runCommand(`client.${id}`)
            return
          case 'reload':
            await this.runCommand('client.reload-config')
            return
          case 'detach':
            await this.runCommand('client.detach')
            return
          case 'stop': {
            const panes = this.state.panes.length
            this.askConfirm(
              'Stop the server?',
              `${panes} pane${panes === 1 ? '' : 's'} in ${this.state.workspaces.length} workspace${this.state.workspaces.length === 1 ? '' : 's'} — everything running in them ends`,
              async () => {
                // The daemon shuts itself down; the client then has nothing to attach
                // to, so it quits too rather than sitting on a dead socket.
                await this.call('daemon.shutdown', {})
                this.options.onExit?.('server stopped')
              }
            )
            return
          }
        }
      }
    }
    this.requestRender()
  }

  /**
   * Drag a split divider to resize.
   *
   * The API half of this has existed since phase 4 — `splitBorders()` reports every
   * divider with the path that names it, and `layout.set_split_ratio` takes exactly
   * that path — but nothing turned a drag into the call. This is that.
   *
   * Three events make a drag: a press on a divider starts one, drags move it, and a
   * release ends it. The press is claimed here so it never reaches "focus the pane
   * under the cursor" — a divider belongs to the split, not to either neighbour.
   *
   * The ratio is recomputed from the pointer's absolute position rather than
   * accumulated from deltas, so a drag that outruns the render loop lands where the
   * pointer actually is instead of drifting behind it.
   */
  /**
   * Drag the sidebar's right edge to resize it.
   *
   * Separate from `handleDivider` because it is not a split: there is no tree path and
   * no `layout.set_split_ratio` at the other end. The width stays in the client, which
   * is the rule for anything that depends on *this* terminal's size.
   */
  private handleSidebarDrag(mouse: MouseEvent): boolean {
    if (this.draggingSidebar) {
      // ONLY `drag` continues a drag. `move` is motion with no button held, and
      // accepting it meant that once a drag had started, merely moving the pointer
      // anywhere kept resizing — the button release was never required. With motion
      // reporting on by default that turned every near-miss into a runaway resize.
      if (mouse.kind === 'drag') {
        // Dragging the inner edge: from the left it is the column itself, from the
        // right it is the distance back to the screen's edge. Without this the handle
        // on a right-docked panel widens it when you drag inward.
        const width = this.dockRight()
          ? Math.max(MIN_SIDEBAR_WIDTH, this.cols - mouse.column)
          : Math.max(MIN_SIDEBAR_WIDTH, mouse.column + 1)
        if (this.panels?.active() === 'preview') this.panels.resizePreviewWidth(this.cols, width)
        else this.sidebarWidthOverride = width
        this.invalidate()
        return true
      }
      // Ignored, for the reason spelled out in `handleDivider`: with motion reporting
      // on, `move` interleaves with a real drag and cannot be read as the end of one.
      if (mouse.kind === 'move') return true
      // Anything else ends it, not just `up`: a drag that loses its release — a
      // pointer leaving the window, a report the terminal never sent — must not stay
      // armed forever. A stray press clears it and is then handled normally.
      this.draggingSidebar = false
      return mouse.kind === 'up'
    }
    if (mouse.kind !== 'down' || mouse.button !== 'left') return false
    const sidebar = this.sidebarArea()
    if (sidebar !== null && this.panels?.active() === 'preview' && mouse.row > sidebar.y && mouse.row < sidebar.y + sidebar.height) {
      const edge = this.dockRight() ? sidebar.x : sidebar.x + sidebar.width - 1
      if (mouse.column === edge || mouse.column === edge + (this.dockRight() ? -1 : 1)) {
        this.draggingSidebar = true
        this.dockFocused = true
        return true
      }
    }
    // A grip, not the whole edge. See `HitRegions.grips`.
    const grip = this.hits.grips.find(
      (entry) => entry.kind === 'sidebar' && entry.y === mouse.row && Math.abs(entry.x - mouse.column) <= 1
    )
    if (grip === undefined) return false
    this.draggingSidebar = true
    return true
  }

  private cancelDockDrag(): void {
    this.draggingSidebar = false
    this.draggingPreview = null
  }

  private handlePreviewDrag(mouse: MouseEvent): boolean {
    const panels = this.panels
    const area = this.panelArea()
    if (panels === null || area === null || panels.active() !== 'preview') {
      this.draggingPreview = null
      return false
    }
    const body = panels.bodyArea(area)
    const { tree } = panels.previewAreas(body)
    if (this.draggingPreview !== panels || tree === null) this.draggingPreview = null
    if (this.draggingPreview !== null) {
      if (mouse.kind === 'drag') {
        panels.resizePreviewTree(mouse.column - body.x, body)
        this.requestRender()
        return true
      }
      if (mouse.kind === 'move') return true
      this.draggingPreview = null
      return mouse.kind === 'up'
    }
    if (mouse.kind !== 'down' || mouse.button !== 'left' || tree === null ||
        mouse.column !== tree.x + tree.width || mouse.row < tree.y || mouse.row >= tree.y + tree.height) return false
    this.draggingPreview = panels
    this.dockFocused = true
    return true
  }

  private async handleDivider(mouse: MouseEvent): Promise<boolean> {
    if (this.drag !== null) {
      // As with the sidebar: only `drag` continues. `move` is the pointer travelling
      // with no button down, and treating it as a drag made a divider follow the
      // pointer around the screen long after the click that started it.
      if (mouse.kind === 'drag') {
        this.drag.moved = true
        await this.resizeDivider(this.drag, mouse)
        return true
      }
      // A `move` does not end a drag, it is just ignored. Motion reporting is on by
      // default, so the terminal emits `move` for the same pointer travel that
      // produces `drag`, and one arriving mid-drag — or one sent just before the
      // press and decoded just after it — used to cancel the resize outright. That is
      // what made dragging a divider stop working, intermittently and then for good.
      // Not resizing on `move` is what keeps the old bug fixed: a released button
      // cannot keep dragging, because only `drag` moves anything.
      if (mouse.kind === 'move') return true
      const wasUp = mouse.kind === 'up'
      const clicked = wasUp && !this.drag.moved
      this.drag = null
      // A press and release on the grip with no movement in between is a click, not a
      // resize of zero columns. That is the gesture that names the pane.
      if (clicked) this.renameFocusedPane()
      return wasUp
    }
    if (mouse.kind !== 'down') return false

    const tab = activeTab(this.state)
    if (tab === null || tab.zoomed) return false
    // A grip, not anywhere along the divider. A border is a long target that a click
    // meant for a pane lands on constantly.
    const grip = this.hits.grips.find(
      (entry) =>
        entry.kind === 'divider' &&
        Math.abs(entry.x - mouse.column) <= 1 &&
        Math.abs(entry.y - mouse.row) <= 1
    )
    if (grip?.path === undefined || grip.direction === undefined) return false

    this.drag = { tabId: tab.tabId, path: grip.path, direction: grip.direction, moved: false }
    return true
  }

  private async resizeDivider(
    drag: { tabId: string; path: readonly boolean[]; direction: 'horizontal' | 'vertical' },
    mouse: MouseEvent
  ): Promise<void> {
    const tab = activeTab(this.state)
    if (tab === null || tab.tabId !== drag.tabId) return
    const border = splitBorders(toLayoutNode(tab.layout), this.contentArea()).find(
      (entry) => entry.path.length === drag.path.length && entry.path.every((step, i) => step === drag.path[i])
    )
    if (border === undefined) return

    const span = drag.direction === 'horizontal' ? border.area.width : border.area.height
    if (span <= 1) return
    const offset =
      drag.direction === 'horizontal' ? mouse.column - border.area.x : mouse.row - border.area.y
    const ratio = offset / span
    // Clamped by the daemon too; clamping here stops a drag off the edge from
    // sending a stream of identical rejected calls.
    if (!(ratio > 0.02 && ratio < 0.98)) return
    if (Math.abs(ratio - border.ratio) < 0.005) return

    await this.call('layout.set_split_ratio', { tabId: tab.tabId, path: [...drag.path], ratio })
  }

  /**
   * herdr-ts: the buttons that put keyboard-only features on the mouse.
   *
   * `⌕ find` (sidebar header) opens Go To, `? keys` (status bar) opens key help, and a
   * click on a mode pill (` COPY `, ` RESIZE `, ` NAVIGATE `) leaves that mode — the
   * rule being that anything reachable by a key also has something on screen to click.
   */
  private async handleChromeButtons(mouse: MouseEvent): Promise<boolean> {
    const on = (span: { x: number; end: number; y: number } | null): boolean =>
      span !== null && mouse.row === span.y && mouse.column >= span.x && mouse.column < span.end
    const { findButton, keysButton, modePill } = this.hits
    if (!on(findButton) && !on(keysButton) && !on(modePill)) return false
    if (mouse.kind !== 'down' || mouse.button !== 'left') return true
    if (on(findButton)) await this.runCommand('client.goto')
    else if (on(keysButton)) await this.runCommand('client.key-help')
    else {
      if (this.copy !== null) this.copy = null
      else this.exitMode()
      this.requestRender()
    }
    return true
  }

  /**
   * A click on a pane's border buttons.
   *
   * Checked before the pane hit test, because the buttons sit *on* the border and the
   * border belongs to the pane: without this the click would fall through to
   * "focus that pane" and the button would do nothing.
   */
  private async handlePaneButton(mouse: MouseEvent): Promise<boolean> {
    if (mouse.kind !== 'down') {
      // Swallow the matching release too, or it reaches the pane underneath.
      return this.hits.paneButtons.some(
        (button) => mouse.row === button.y && mouse.column >= button.x && mouse.column < button.end
      )
    }
    const button = this.hits.paneButtons.find(
      (entry) => mouse.row === entry.y && mouse.column >= entry.x && mouse.column < entry.end
    )
    if (button === undefined) return false

    switch (button.action) {
      case 'search': {
        // Copy mode with its `/` prompt already open: type, Enter, `n`/`N`, Esc.
        if (this.state.focusedPaneId !== button.paneId) await this.call('pane.focus', { paneId: button.paneId })
        this.state = { ...this.state, focusedPaneId: button.paneId }
        await this.runCommand('client.copy-mode')
        if (this.copy !== null && this.copy.paneId === button.paneId) {
          this.copy.prompt = { direction: 'forward', text: '' }
          this.requestRender()
        }
        return true
      }
      case 'split-right':
        await this.call('pane.split', { targetPaneId: button.paneId, direction: 'right', focus: true })
        return true
      case 'split-down':
        await this.call('pane.split', { targetPaneId: button.paneId, direction: 'down', focus: true })
        return true
      case 'close':
        await this.call('pane.close', { paneId: button.paneId })
        return true
    }
  }

  /**
   * Notify when an agent's state changes to one worth interrupting for.
   *
   * On the *transition*, not the state: a pane that has been blocked for a minute
   * must not ring on every poll. Each pane's previous status comes from the snapshot
   * we are replacing, which is the only place it is recorded — the client keeps no
   * side table, because agent state is the daemon's to own.
   *
   * One notification per refresh however many panes changed, since the point is to get
   * the user's attention once, not to count events at them. `blocked` wins a tie: it
   * is the state that is waiting on the human.
   */
  private ringForAgentChanges(previous: SessionStateSnapshot, next: SessionStateSnapshot): void {
    const { agentDone, agentBlocked } = this.config.sound
    const before = new Map(previous.panes.map((pane) => [pane.paneId, pane]))
    const activeTabId = activeTab(next)?.tabId ?? null

    let kind: SoundKind | null = null
    let soundPane: PaneRecord | null = null
    for (const pane of next.panes) {
      const now = pane.agentStatus ?? null
      if (now === null) continue
      const was = before.get(pane.paneId)?.agentStatus ?? undefined
      // A pane the previous snapshot did not have is not a transition: attaching to a
      // session full of blocked agents should not play a fanfare.
      if (was === undefined || was === now) continue
      // Only from `working`: idle -> done is the agent exiting, which the user did.
      const fromWork = was === 'working' || (now === 'blocked' && was !== 'blocked')
      if (!fromWork) continue
      const event: 'blocked' | 'done' | null = now === 'blocked' ? 'blocked' : now === 'idle' || now === 'done' ? 'done' : null
      if (event === null) continue
      // herdr's `active_tab_suppresses_notifications`: the user is looking at the pane.
      // Ours needs a focus report to say so; an unknown focus does not suppress.
      const tabId = tabContaining(next, pane.paneId)?.tabId ?? null
      const suppressed = tabId === activeTabId && this.outerFocused === true
      this.notifyAgent(pane, event, tabId !== activeTabId, suppressed)
      // herdr: a finished turn in a tab you are watching plays nothing; a request does.
      if (event === 'done' && suppressed) continue
      if (!this.soundAllows(pane.agent ?? null)) continue
      if (event === 'blocked' && agentBlocked) {
        kind = 'blocked'
        soundPane = pane
        break
      }
      if (event === 'done' && agentDone && kind === null) {
        kind = 'done'
        soundPane = pane
      }
    }
    if (kind === null || soundPane === null) return

    // herdr's `path_for`: the per-kind file, else `ui.sound.path`, else the bundled one.
    const own = kind === 'blocked' ? this.config.sound.blockedPath : this.config.sound.donePath
    const custom = own.length > 0 ? own : this.config.sound.path
    // The bell is the fallback, not the mechanism: a machine with no audio player at
    // all still gets whatever its terminal does with `\x07`.
    if (!playSound(kind, custom)) this.options.write('\u0007')
  }

  /** herdr's `SoundConfig::allows`: `ui.sound.enabled`, then the agent's own setting. */
  private soundAllows(agent: string | null): boolean {
    const sound = this.config.sound
    if (!sound.enabled) return false
    if (agent === null) return true
    const key = SOUND_AGENT_ALIASES[agent] ?? agent.replace(/-/gu, '_')
    return sound.agents[key] !== 'off'
  }

  /**
   * herdr's agent notification, delivered as `ui.toast.delivery` says after
   * `ui.toast.delay_seconds`: `herdr` shows it in-app when the pane is in another tab
   * (on the status line until phase 17 brings a toast surface), `terminal` and `system`
   * send it out when the user is not already looking at the pane.
   */
  private notifyAgent(pane: PaneRecord, event: 'blocked' | 'done', background: boolean, suppressed: boolean): void {
    const delivery = this.config.toast.delivery
    if (delivery === 'off') return
    if (delivery === 'herdr' ? !background : suppressed) return
    const agent = pane.agent ?? null
    if (agent === null) return
    const expected = pane.agentStatus
    const send = (): void => {
      this.pendingNotifications.delete(pane.paneId)
      if (this.closed) return
      // herdr re-checks at delivery: a state that moved on in the delay is not news.
      const current = this.state.panes.find((candidate) => candidate.paneId === pane.paneId)
      if (current === undefined || current.agentStatus !== expected || (current.agent ?? null) !== agent) return
      const title = `${agent} ${event === 'blocked' ? 'needs attention' : 'finished'}`
      const context = this.notificationContext(current)
      if (delivery === 'herdr') {
        this.toasts.push({ kind: event === 'blocked' ? 'attention' : 'finished', title, body: context, paneId: pane.paneId })
        this.scheduleToastRedraw()
        this.requestRender()
      } else if (delivery === 'terminal') {
        const sequence = terminalNotificationSequence(process.env, title, context)
        if (sequence !== null) this.options.write(sequence)
      } else {
        showSystemNotification(title, context)
      }
    }
    const existing = this.pendingNotifications.get(pane.paneId)
    if (existing !== undefined) clearTimeout(existing)
    const delay = this.config.toast.delaySeconds
    if (delay === 0) {
      send()
      return
    }
    const timer = setTimeout(send, delay * 1000)
    timer.unref()
    this.pendingNotifications.set(pane.paneId, timer)
  }

  /** herdr's worktree API, through the daemon (`herdr.worktree`). */
  private async herdrWorktree(method: HerdrWorktreeParams['method'], params: Record<string, unknown>): Promise<HerdrWorktreeResult> {
    try {
      return await this.options.client.call('herdr.worktree', { method, params })
    } catch (error) {
      return { ok: false, error: { code: 'request_failed', message: messageOf(error) } }
    }
  }

  /** herdr's `begin_worktree_action_for`: guard, then `worktree.list`, then the dialog. */
  private async beginWorktreeAction(kind: 'new' | 'open' | 'remove', workspaceId: string | null): Promise<void> {
    if (workspaceId === null) return
    const linked = this.worktreeGroups[workspaceId]?.linked === true
    if (kind !== 'remove' && linked) {
      this.setStatus('New and open worktree actions start from the repo parent workspace.')
      return
    }
    if (kind === 'remove' && !linked) {
      this.setStatus('This workspace is not a Herdr-managed worktree checkout.')
      return
    }
    const publicId = this.publicWorkspaceIds[workspaceId] ?? workspaceId
    const answer = await this.herdrWorktree('worktree.list', { workspace_id: publicId })
    if (!answer.ok) {
      this.setStatus(answer.error.message)
      return
    }
    const result = answer.result as { source?: { repo_name?: string }; worktrees?: ReadonlyArray<Record<string, unknown>> }
    const worktrees = result.worktrees ?? []
    if (kind === 'new') {
      this.worktreeDialog = new WorktreeCreateDialog(publicId, result.source?.repo_name ?? 'repo', answer.worktreeDirectory)
    } else if (kind === 'open') {
      const entries = worktrees
        .filter((entry) => entry['is_bare'] !== true && entry['is_prunable'] !== true)
        .map((entry) => ({
          path: String(entry['path']),
          branch: typeof entry['branch'] === 'string' ? entry['branch'] : null,
          isLinked: entry['is_linked_worktree'] === true,
          isDetached: entry['is_detached'] === true,
          openWorkspaceId: typeof entry['open_workspace_id'] === 'string' ? entry['open_workspace_id'] : null,
          label: typeof entry['branch'] === 'string' ? entry['branch'] : String(entry['label'] ?? '')
        }))
      if (entries.length === 0) {
        this.setStatus('No Git worktrees found for this repo.')
        return
      }
      this.worktreeDialog = new WorktreeOpenDialog(publicId, entries)
    } else {
      const entry = worktrees.find((candidate) => candidate['open_workspace_id'] === publicId)
      if (entry === undefined) {
        this.setStatus('This workspace is not a Herdr-managed worktree checkout.')
        return
      }
      this.worktreeDialog = new WorktreeRemoveDialog(publicId, String(entry['path']))
    }
    this.requestRender()
  }

  /** herdr's `handle_worktree_endpoint_result`. */
  private async applyWorktreeOutcome(outcome: WorktreeOutcome): Promise<void> {
    const dialog = this.worktreeDialog
    if (dialog === null) return
    switch (outcome.kind) {
      case 'none':
        return
      case 'close':
        this.worktreeDialog = null
        return
      case 'create': {
        this.requestRender()
        const answer = await this.herdrWorktree('worktree.create', { workspace_id: outcome.workspaceId, branch: outcome.branch, base: 'HEAD', focus: false })
        if (!answer.ok) {
          dialog.failed(answer.error.message)
          return
        }
        if (this.worktreeDialog === dialog) this.worktreeDialog = null
        const tab = (answer.result as { tab?: { tab_id?: string } }).tab?.tab_id
        if (tab !== undefined) await this.herdrWorktree('tab.focus', { tab_id: tab })
        await this.refreshState()
        return
      }
      case 'open': {
        this.requestRender()
        const answer = await this.herdrWorktree('worktree.open', { workspace_id: outcome.workspaceId, path: outcome.path, focus: true })
        if (!answer.ok) {
          dialog.failed(answer.error.message)
          return
        }
        if (this.worktreeDialog === dialog) this.worktreeDialog = null
        await this.refreshState()
        return
      }
      case 'remove': {
        this.requestRender()
        const answer = await this.herdrWorktree('worktree.remove', { workspace_id: outcome.workspaceId, force: outcome.force })
        if (!answer.ok) {
          const lower = answer.error.message.toLowerCase()
          const notWorkingTree = lower.includes('is not a working tree') || lower.includes('is not a worktree')
          if (!outcome.force && dialog instanceof WorktreeRemoveDialog && (answer.error.code === 'dirty_worktree_requires_force' || (answer.error.code === 'worktree_remove_failed' && notWorkingTree))) dialog.needsForce()
          else dialog.failed(answer.error.message)
          return
        }
        if (this.worktreeDialog === dialog) this.worktreeDialog = null
        await this.refreshState()
        return
      }
    }
  }

  /** herdr's `focus_visible_notification`: drop the visible card, promote the next, focus its pane. */
  private async openNotificationTarget(): Promise<void> {
    const toast = this.toasts.dismiss()
    this.scheduleToastRedraw()
    this.requestRender()
    if (toast === null || toast.paneId === null || paneById(this.state, toast.paneId) === null) return
    await this.call('pane.focus', { paneId: toast.paneId })
  }

  /** One timer for whichever toast expires next; expiry is a redraw. */
  private scheduleToastRedraw(): void {
    if (this.toastTimer !== null) clearTimeout(this.toastTimer)
    this.toastTimer = null
    const card = this.toasts.remainingMs()
    const clip = this.clipboardToastUntil > Date.now() ? this.clipboardToastUntil - Date.now() : null
    const next = [card, clip].filter((ms): ms is number => ms !== null)
    if (next.length === 0) return
    this.toastTimer = setTimeout(() => {
      this.toastTimer = null
      this.requestRender()
      this.scheduleToastRedraw()
    }, Math.min(...next) + 10)
    this.toastTimer.unref()
  }

  /** herdr's `notification_context`: `workspace · n`, plus the tab when there are several. */
  private notificationContext(pane: PaneRecord): string {
    const owner = tabContaining(this.state, pane.paneId)
    const workspace = owner === null ? null : workspaceById(this.state, owner.workspaceId)
    if (owner === null || workspace === null) return ''
    let context = `${workspaceTitle(workspace)} · ${workspace.number}`
    const tabs = tabsOf(this.state, workspace.workspaceId)
    if (tabs.length > 1) {
      const tab = tabs.find((candidate) => candidate.tabId === owner.tabId)
      if (tab !== undefined) context += ` · ${tabTitle(tab)}`
    }
    return context
  }

  /** The pane the last in-app notification was about (herdr's `open_notification_target`). */
  /** herdr's in-app notification cards (`ui.toast.delivery = "herdr"`). */
  private readonly toasts = new NotificationToasts()
  /** Where the visible card was drawn, so a click on it opens its target. */
  private toastRect: Rect | null = null
  /** When the clipboard toast (`● copied to clipboard`) disappears. */
  private clipboardToastUntil = 0
  private toastTimer: NodeJS.Timeout | null = null
  /** The pane focused before the current one (herdr's `last_pane`). */
  private previousPaneId: string | null = null
  /** `keys.preset = "simple"`: each of its status-line explanations is said once a session. */
  private optionHintShown = false
  private simpleNoticeShown = false
  /** `command.manifest`'s answer, refetched after a config change. */
  private commandManifest: readonly { command_id: string; index: number }[] | null = null

  /** Agent notifications waiting out `ui.toast.delay_seconds`, by pane. */
  private readonly pendingNotifications = new Map<string, NodeJS.Timeout>()
  /** The outer terminal's focus from mode 1004 reports; null until the first one. */
  private outerFocused: boolean | null = null


  // -------------------------------------------------------------------------
  // The docked panel: explorer, search, source control
  // -------------------------------------------------------------------------

  /**
   * The pane the panel is looking at: the focused one.
   *
   * Its *id*, not its cwd. `pane.cwd` is where the pane was spawned, and a shell that
   * has `cd`-ed since leaves it untouched — so sending it asked about the wrong
   * repository, or about `/`. The daemon resolves the id to the shell's live directory.
   *
   * Following the focused pane rather than remembering a folder is what makes the panel
   * useful with a fleet of agents, each in its own worktree — switching pane switches
   * repository, with nothing to configure.
   */
  private scmPaneId(): string | null {
    return this.panels?.browser.paneId ?? this.state.focusedPaneId
  }

  private browserPanels(paneId: string, view: ViewId): SidebarPanels {
    let panels = this.panePanels.get(paneId)
    if (panels === undefined) {
      panels = new SidebarPanels(view, panelSettings(this.config))
      panels.browser.pinned = !this.config.sidebar.followPane
      const instance = panels
      panels.browser.connect(paneId, this.options.client, () => {
        if (this.panels === instance) this.requestRender()
      })
      this.panePanels.set(paneId, panels)
    }
    panels.applySettings(panelSettings(this.config))
    return panels
  }

  private async followBrowserPane(): Promise<void> {
    this.cancelDockDrag()
    const paneId = this.state.focusedPaneId
    if (paneId === null || this.panels === null) return
    const view = this.panels.active() === 'preview' ? 'explorer' : this.panels.active()
    this.panels.browser.setVisible(false)
    const panels = this.browserPanels(paneId, view)
    this.panels = panels
    this.requestRender()
    await panels.browser.refresh()
    if (this.panels === panels) await this.primeView(panels.active())
  }

  /**
   * Open the dock on `view`, building the container if it is not up.
   *
   * The container is what makes a switch cheap, so it outlives a switch and not a
   * close: reopening the dock starts from a fresh listing, which is what `C-b e` meant
   * before this phase and still means now.
   */
  private async openPanel(view: ViewId): Promise<void> {
    // Asking for a view is asking to use it, so the dock takes the keyboard back even
    // when it was already open behind a pager.
    this.dockFocused = true
    if (this.panels === null) {
      // `[sidebar] remember-view` decides whether reopening lands on the view you left
      // or on the one the command names. A command that names a view always wins —
      // `C-b g` means Source Control whatever was last on screen — so the remembered
      // view only applies to the generic open.
      const start = this.config.sidebar.rememberView ? (this.lastView ?? view) : view
      const paneId = this.state.focusedPaneId
      if (paneId === null) return
      this.panels = this.browserPanels(paneId, start)
      this.panels.show(start)
      this.requestRender()
      await this.panels.browser.refresh()
      await this.primeView(start)
      return
    }
    // Asking for Search *by its command* is the find gesture, so it puts the caret in
    // the query box. Reaching it with `2` or the activity bar does not — see `panel.ts`.
    await this.applyPanelOutcome(view === 'search' ? this.panels.contentSearch() : this.panels.show(view))
  }

  /**
   * Fetch what the current `[sidebar]` settings need but the active view does not.
   *
   * Only the gap, and only when it is a gap: a status that is already loaded is left
   * alone, so a reload that changed the icon theme costs no round trip at all.
   */
  private async primeForSettings(): Promise<void> {
    const panels = this.panels
    if (panels === null) return
    const wantsStatus = this.config.sidebar.gitFooter || this.config.sidebar.layout === 'unified'
    if (!wantsStatus || panels.scm.status !== null) return
    await this.refreshScm()
  }

  /** Fetch whatever a view needs the first time it is looked at. */
  private async primeView(view: ViewId): Promise<void> {
    if (view === 'scm') {
      await this.refreshScm()
      return
    }
    // Two `[sidebar]` settings make the Source Control status a *dock-wide* fact rather
    // than one view's: the Git footer draws the branch under every view, and `unified`
    // layout draws the changes list beside the tree. Without this both come up blank on
    // open and stay blank until somebody visits Source Control by hand, which is the
    // one thing those settings exist to avoid.
    if (this.config.sidebar.gitFooter || this.config.sidebar.layout === 'unified') {
      await this.refreshScm()
    }
    if (view === 'explorer') {
      await this.listExplorer('')
      // Decorations come from the same status the panel uses, fetched once on open. A
      // tree with no git markers is a file manager; the markers are the point.
      await this.refreshExplorerStatus()
      return
    }
    this.requestRender()
  }

  /**
   * Re-read the branch line for every workspace, when the list has actually changed.
   *
   * Keyed on the workspace ids and their directories, so the common case — a pane
   * opening, output arriving, focus moving — costs a string comparison and no round
   * trip. `adoptState` runs on every snapshot, and a `git status` per workspace on
   * every snapshot is exactly the thing PHASE-11 refused to do for the drawers.
   */
  private async refreshRepoSummaries(force = false): Promise<void> {
    const workspaces = this.state.workspaces
    const key = workspaces.map((workspace) => `${workspace.workspaceId}:${workspace.cwd}`).join('|')
    if (!force && key === this.summaryKey) return
    this.summaryKey = key
    if (workspaces.length === 0) {
      this.repoSummaries = new Map()
      return
    }
    try {
      const result = (await this.options.client.call('git.summary', {
        paths: workspaces.map((workspace) => workspace.cwd)
      } as never)) as GitSummaryResult
      const byPath = new Map(result.summaries.map((summary) => [summary.path, summary]))
      const next = new Map<string, GitRepoSummary>()
      for (const workspace of workspaces) {
        const summary = byPath.get(workspace.cwd)
        if (summary !== undefined) next.set(workspace.workspaceId, summary)
      }
      this.repoSummaries = next
      this.requestRender()
    } catch {
      // A sidebar line is not worth a visible error: the row simply has no branch.
      this.repoSummaries = new Map()
    }
  }

  /** Re-read the status. Every mutation returns one, so this is only for open and `r`. */
  private async refreshScm(): Promise<void> {
    const panels = this.panels
    if (panels === null) return
    const paneId = this.scmPaneId()
    if (paneId === null) {
      panels.scm.fail('no focused pane')
      this.requestRender()
      return
    }
    await this.callScm('git.status', { paneId })
    // `r` means "the repository moved under me", which is true of the sidebar's branch
    // lines as well as of this panel.
    void this.refreshRepoSummaries(true)
    // And whichever drawers are open — which is none of them unless the user opened
    // one. That is the whole of PHASE-11's caching story: a refresh with everything
    // collapsed runs one `git status` and not nine.
    for (const id of panels.scm.drawers.expandedIds()) {
      panels.scm.drawers.reload(id)
      await this.fetchDrawer(id)
    }
  }

  /**
   * Fetch one drawer's rows.
   *
   * One RPC, one `git` command. The reply is dropped if the dock has closed or the
   * drawer has been collapsed since — see `DrawersPanel.adopt`.
   */
  private async fetchDrawer(id: GitDrawerId): Promise<void> {
    const panels = this.panels
    const paneId = this.scmPaneId()
    if (panels === null) return
    if (paneId === null) {
      panels.scm.drawers.fail(id, 'no focused pane')
      this.requestRender()
      return
    }
    // File History is the one drawer that needs something selected, and it says so
    // itself rather than being hidden — a drawer that disappears reads as broken.
    const path = id === 'fileHistory' ? this.drawerFilePath() : undefined
    if (id === 'fileHistory' && path === null) {
      panels.scm.drawers.adopt({ drawer: id, rows: [], note: 'select a file to see its history' })
      this.requestRender()
      return
    }
    try {
      const result = (await this.options.client.call('git.drawer', {
        paneId,
        drawer: id,
        ...(path === undefined || path === null ? {} : { path })
      } as never)) as GitDrawerResult
      if (this.panels === panels) panels.scm.drawers.adopt(result)
    } catch (error) {
      if (this.panels === panels) panels.scm.drawers.fail(id, messageOf(error))
    }
    this.requestRender()
  }

  /**
   * Whose history File History shows: the changes list's selection, else the tree's.
   *
   * Two cursors can name a file and both are the user pointing at one. The changes
   * list wins because that is the view the drawer is in.
   */
  private drawerFilePath(): string | null {
    const panels = this.panels
    if (panels === null) return null
    const row = panels.scm.selected()
    if (row?.entry !== undefined) return row.entry.path
    const node = panels.explorer.selected()
    return node !== null && node.kind === 'file' && node.path !== '' ? node.path : null
  }

  /**
   * Run one source-control call and adopt the status it returns.
   *
   * Goes to the client directly rather than through `this.call`, which catches and
   * routes the message to the status bar. That is right for a pane action and wrong
   * here twice over: the panel would sit on "loading…" forever, and the status bar is
   * showing the panel's own key hints while it is open, so the message would never be
   * seen at all. "not inside a git repository" is about the thing being looked at and
   * belongs where you are looking.
   */
  private async callScm(
    method: 'git.status' | 'git.stage' | 'git.unstage' | 'git.discard' | 'git.commit' | 'git.checkout',
    params: Record<string, unknown>
  ): Promise<void> {
    const panels = this.panels
    if (panels === null) return
    try {
      const status = (await this.options.client.call(method, params as never)) as GitStatusResult
      if (this.panels === panels) panels.scm.adopt(status)
    } catch (error) {
      if (this.panels === panels) panels.scm.fail(messageOf(error))
    }
    this.requestRender()
  }

  /**
   * Open the Changes overlay for a pane, and fetch its patch.
   *
   * The dock is **not** released: the overlay is drawn over it and closing it puts the
   * reader back exactly where they were, with the same file under the same cursor. That
   * is the difference from the old route, which split a pane and changed the layout to
   * show a diff.
   */
  private async openDiff(options: { paneId?: string; paths?: readonly string[]; staged?: boolean } = {}): Promise<void> {
    const paneId = options.paneId ?? this.state.focusedPaneId
    if (paneId === null) return
    const view = this.diff ?? new DiffView()
    this.diff = view
    view.staged = options.staged ?? view.staged
    view.subject = this.diffSubject(paneId)
    this.diffPaths = options.paths ?? null
    this.diffPaneId = paneId
    this.requestRender()
    await this.fetchDiff(paneId)
  }

  /** Who the reader is asking about — the half of the header no patch can carry. */
  private diffSubject(paneId: string): DiffSubject {
    const pane = paneById(this.state, paneId)
    const workspace = activeWorkspace(this.state)
    const summary = workspace === null ? undefined : this.repoSummaries.get(workspace.workspaceId)
    return {
      agent: pane?.agent ?? null,
      agentStatus: pane?.agentStatus ?? null,
      pane: pane === null ? 'pane' : paneTitle(pane),
      // The pane is in a checkout the workspace is not. Derived rather than stored:
      // `git worktree add` in a pane we are showing would make any remembered answer
      // wrong in the one case it matters.
      ownWorktree: summary !== undefined && summary.isRepo && pane !== null && !pane.cwd.startsWith(workspace?.cwd ?? '')
    }
  }

  private async fetchDiff(paneId: string): Promise<void> {
    const view = this.diff
    if (view === null) return
    try {
      const result = (await this.options.client.call('git.diff', {
        paneId,
        staged: view.staged,
        ...(this.diffPaths === null ? {} : { paths: this.diffPaths })
      } as never)) as GitDiffResult
      if (this.diff === view) view.adopt(result)
    } catch (error) {
      if (this.diff === view) view.fail(messageOf(error))
    }
    this.requestRender()
  }

  /** Forget the overlay and everything scoped to it. Three fields, one place. */
  private closeDiff(): void {
    this.diff = null
    this.diffPaths = null
    this.diffPaneId = null
  }

  private async applyDiffOutcome(outcome: DiffOutcome): Promise<void> {
    const view = this.diff
    if (view === null) return
    switch (outcome.kind) {
      case 'none':
        this.requestRender()
        return
      case 'close':
        this.closeDiff()
        this.requestRender()
        return
      case 'refresh':
      case 'toggleStaged': {
        const paneId = this.diffPaneId
        if (paneId === null) return
        await this.fetchDiff(paneId)
        return
      }
      case 'edit':
        await this.openInExternalEditor(outcome.path, view.staged)
        return
      case 'pager': {
        // The route this overlay replaced, kept as a key rather than deleted: `git
        // diff` in a pane is the user's own pager, already configured, and there are
        // patches — a forty-file refactor — where that is still the better surface.
        const args = outcome.staged ? ['diff', '--staged', '--', outcome.path] : ['diff', '--', outcome.path]
        this.closeDiff()
        await this.call('pane.split', {
          direction: 'right',
          focus: true,
          command: 'git',
          args,
          cwd: view.result?.root ?? ''
        })
        return
      }
    }
  }

  /** Route whatever the container or the active view decided. */
  private async applyPanelOutcome(result: PanelOutcome): Promise<void> {
    switch (result.view) {
      case 'panel':
        if (result.outcome === 'follow') {
          await this.followBrowserPane()
          return
        }
        if (result.outcome === 'close') {
          this.closePanels()
          return
        }
        if (result.outcome === 'switched') {
          await this.primeSwitched()
          return
        }
        this.requestRender()
        return
      case 'explorer':
        await this.applyExplorerOutcome(result.outcome)
        return
      case 'scm':
        await this.applyScmOutcome(result.outcome)
        return
      case 'search':
        await this.applySearchOutcome(result.outcome)
        return
      case 'preview':
        await this.applyPreviewOutcome(result.outcome)
        return
      case 'changes':
        // Not a view switch, so the dock keeps whatever it was showing behind it.
        await this.openDiff()
        return
    }
  }

  /**
   * The preview asked for something. There are only two things it can ask for.
   *
   * `open` is the one that matters: the preview is for glancing, and `⏎` inside it
   * hands the file to `$PAGER` in a pane — which is where reading belongs and has been
   * the position for three phases. The embedded view does not replace that; it gets you
   * to the point of deciding whether you want it.
   */
  private async applyPreviewOutcome(outcome: PreviewOutcome): Promise<void> {
    const panels = this.panels
    if (panels === null) return
    switch (outcome.kind) {
      case 'none':
        this.requestRender()
        return
      case 'refresh': {
        const path = panels.preview.path
        if (path !== null) await panels.browser.read(path, panels.previewWidth(this.panelArea() ?? { x: 0, y: 0, width: 80, height: 24 }), true)
        return
      }
      case 'close':
        this.closePanels()
        return
      case 'open': {
        const root = panels.explorer.root
        if (root === '') return
        await this.openInPager(`${root}/${outcome.path}`, root, null)
        return
      }
    }
  }

  /**
   * Fetch a file for the preview.
   *
   * The reply is matched against what the panel asked for, so a cursor moving faster
   * than the daemon can read cannot leave the wrong file on screen — `PreviewPanel`
   * drops anything that is not an answer to the question still being asked.
   */
  private async readPreview(path: string): Promise<void> {
    const panels = this.panels
    const paneId = this.scmPaneId()
    if (panels === null) return
    if (paneId === null) {
      panels.preview.fail(path, 'no focused pane')
      this.requestRender()
      return
    }
    // The columns the *file* gets, not the dock's: with the tree beside it they differ.
    const area = this.panelArea()
    const width = area === null ? MIN_SIDEBAR_WIDTH : panels.previewWidth(area)
    this.requestRender()
    try {
      // **The root travels with the path.** Every path that reaches here is a row of
      // the explorer tree, and a tree row is relative to the root that listing came
      // back with. Leaving the daemon to re-derive a root meant it derived a *different*
      // one whenever the focused pane had `cd`-ed or focus had moved to a pane in
      // another repository — and then the click either failed with "path escapes the
      // root" or, worse, previewed a file of the same name somewhere else entirely.
      await panels.browser.read(path, width)
    } catch (error) {
      if (this.panels === panels) panels.preview.fail(path, messageOf(error))
    }
    this.requestRender()
  }

  /**
   * Load what the newly-shown view has never loaded.
   *
   * Only what is *missing*, not a refresh: the point of the container is that a view
   * you come back to is the view you left, cursor and scroll included, and re-fetching
   * would throw that away for a tree whose contents have almost certainly not changed
   * in the two seconds since you looked at it. `r` is still there for when they have.
   */
  private async primeSwitched(): Promise<void> {
    const panels = this.panels
    if (panels === null) return
    this.requestRender()
    const view = panels.active()
    if (view === 'scm' && panels.scm.status === null) await this.refreshScm()
    if (view === 'explorer' && panels.explorer.root === '') {
      await this.listExplorer('')
      await this.refreshExplorerStatus()
    }
    if (view === 'preview') {
      // Arriving at an empty preview with a file under the tree's cursor: show it.
      // See `SidebarPanels.previewTarget`.
      const target = panels.previewTarget()
      if (target !== null) {
        panels.preview.request(target)
        await this.readPreview(target)
      }
    }
  }

  private async applyScmOutcome(outcome: ScmOutcome): Promise<void> {
    const panels = this.panels
    if (panels === null) return
    const panel = panels.scm
    const paneId = this.scmPaneId()
    switch (outcome.kind) {
      case 'none':
        this.requestRender()
        return
      case 'close':
        this.closePanels()
        return
      case 'refresh':
        await this.refreshScm()
        return
      case 'branches':
        await this.openBranches()
        return
      case 'sync':
        await this.syncScm()
        return
      case 'stage':
        if (paneId === null) return
        await this.callScm('git.stage', { paneId, paths: [...outcome.paths] })
        return
      case 'unstage':
        if (paneId === null) return
        await this.callScm('git.unstage', { paneId, paths: [...outcome.paths] })
        return
      case 'discard': {
        if (paneId === null) return
        const [path] = outcome.paths
        if (path === undefined) return
        // The wording distinguishes the two outcomes, because only one of them is
        // recoverable: an untracked file is deleted, with no version to restore.
        this.askConfirm(
          outcome.untracked > 0 ? 'Delete this file?' : 'Discard changes?',
          outcome.untracked > 0 ? `${path} is untracked and will be deleted` : `${path} will be restored from the index`,
          async () => {
            await this.callScm('git.discard', { paneId, paths: [path] })
          }
        )
        this.requestRender()
        return
      }
      case 'suggest': {
        if (paneId === null) return
        await this.draftCommit(paneId)
        return
      }
      case 'drawer':
        if (outcome.fetch) await this.fetchDrawer(outcome.id)
        this.requestRender()
        return
      case 'drawerMenu':
        this.openDrawerMenu(outcome.drawer, outcome.row)
        return
      case 'open':
        await this.openInExternalEditor(outcome.path, outcome.staged)
        return
      case 'commit': {
        if (paneId === null) return
        if (panel.status === null || panel.status.staged.length === 0) {
          panel.fail('nothing staged to commit')
          this.requestRender()
          return
        }
        this.prompt = { dialog: new PromptDialog('commit message', ''), kind: 'commit', id: paneId }
        this.requestRender()
        return
      }
      case 'review':
        await this.openDiff()
        return
      case 'diff': {
        if (paneId === null) return
        // Not rendered *in the dock*, which is what three phases refused and were right
        // to: thirty-four columns cannot hold a diff, and a bad one there would help
        // nobody. It opens the Changes overlay instead — the whole terminal, over the
        // dock rather than instead of it, so `esc` puts this cursor back where it was.
        // `P` in there still spawns `git diff` in a pane for a reader who would rather
        // have their own pager.
        await this.openDiff({ paneId, paths: [outcome.path], staged: outcome.staged })
        return
      }
    }
  }


  /**
   * Draft a commit message and open the commit box with it in.
   *
   * The draft is a *starting point*, never a commit: it lands in the same prompt `c`
   * opens, with the caret after it, and nothing is committed until the user presses
   * Enter. `[sidebar] ai-commit` decides whether the local `claude` CLI is consulted;
   * off — the default — and the daemon starts no subprocess at all and writes the
   * subject from the staged filenames.
   *
   * A note travels back when the model was asked for and did not run, and it is shown
   * *beside a usable message* rather than instead of one: a missing CLI is a reason the
   * draft is plainer, not a reason there is no draft.
   */
  private async draftCommit(paneId: string): Promise<void> {
    const panels = this.panels
    if (panels === null) return
    const panel = panels.scm
    if (panel.status === null || panel.status.staged.length === 0) {
      panel.fail('nothing staged to describe')
      this.requestRender()
      return
    }
    panel.report(this.config.sidebar.aiCommit ? 'drafting…' : 'drafting from filenames…')
    this.requestRender()
    try {
      const result = (await this.options.client.call('git.suggest', {
        paneId,
        ai: this.config.sidebar.aiCommit
      } as never)) as GitSuggestResult
      if (this.panels !== panels) return
      // `✧` only when a model actually wrote it, as in herdr-sidebar. A prefix that
      // appeared whatever produced the line would stop meaning anything.
      const label = result.source === 'claude' ? '✧ commit message' : 'commit message'
      this.prompt = { dialog: new PromptDialog(label, result.message), kind: 'commit', id: paneId }
      // The "drafting…" note is cleared either way: a note describes the call that
      // produced it, and this call is over.
      panel.report(result.note ?? '')
    } catch (error) {
      if (this.panels === panels) panel.fail(messageOf(error))
    }
    this.requestRender()
  }

  /** Close the dock and give the keyboard back. */
  private closePanels(): void {
    this.cancelDockDrag()
    // Remembered before the container goes, for `[sidebar] remember-view`. Kept even
    // when the setting is off: turning it on should not need a restart to work.
    this.lastView = this.panels?.active() ?? this.lastView
    this.panels?.browser.setVisible(false)
    this.panels = null
    this.branches = null
    this.setStatus('')
    this.requestRender()
  }

  /**
   * Open the branch picker over the Source Control panel.
   *
   * The branches are fetched here rather than held by the panel, for the reason the
   * daemon holds no status either: a checkout in a pane the user is looking at changes
   * them, and a list cached when the panel opened would offer a branch that has since
   * been deleted.
   */
  private async openBranches(): Promise<void> {
    const panels = this.panels
    const paneId = this.scmPaneId()
    if (panels === null || paneId === null) return
    try {
      const result = (await this.options.client.call('git.branches', { paneId } as never)) as GitBranchesResult
      if (this.panels !== panels) return
      if (result.branches.length === 0) {
        panels.scm.fail('no branches yet — this repository has no commits')
      } else {
        this.branches = new BranchPicker(result.branches)
      }
    } catch (error) {
      if (this.panels === panels) panels.scm.fail(messageOf(error))
    }
    this.requestRender()
  }

  private async applyBranchOutcome(outcome: BranchOutcome): Promise<void> {
    switch (outcome.kind) {
      case 'none':
        this.requestRender()
        return
      case 'close':
        this.branches = null
        this.requestRender()
        return
      case 'checkout': {
        this.branches = null
        const paneId = this.scmPaneId()
        if (paneId === null) return
        // `git.checkout` returns the status on the new branch, so adopting it is what
        // updates the panel's branch line — there is no second call and no refresh.
        await this.callScm('git.checkout', {
          paneId,
          branch: outcome.branch.name,
          remote: outcome.branch.remote
        })
        // The tree's decorations are about the old branch's working tree until now.
        await this.refreshExplorerStatus()
        return
      }
    }
  }

  /**
   * Sync, and say what git said.
   *
   * Not routed through `callScm`, because this is the one source-control call whose
   * *success* has something to report: which commits moved, or that there was nothing
   * to do. A failure still lands in the panel as an error, which is where a rebase
   * conflict has to appear — see `git.ts` for why push never runs after one.
   */
  private async syncScm(): Promise<void> {
    const panels = this.panels
    const paneId = this.scmPaneId()
    if (panels === null || paneId === null) return
    panels.scm.report('syncing…')
    this.requestRender()
    try {
      const result = (await this.options.client.call('git.sync', { paneId } as never)) as GitSyncResult
      if (this.panels !== panels) return
      panels.scm.adopt(result.status)
      panels.scm.report(result.message)
    } catch (error) {
      if (this.panels === panels) panels.scm.fail(messageOf(error))
    }
    this.requestRender()
  }

  /**
   * A click in the docked panel.
   *
   * Returns true once it has been handled, so the event does not carry on to a pane
   * underneath — the panel occupies the sidebar's columns and nothing is behind it.
   */
  private async handlePanelClick(mouse: MouseEvent): Promise<boolean> {
    const sidebar = this.panelArea()
    const panels = this.panels
    if (sidebar === null || panels === null) return false
    if (!contains(sidebar, mouse.column, mouse.row)) return false
    // Clicking in the dock is asking to use it, so it takes the keyboard back — the
    // mirror of `releaseDock`, and the reason a wheel over it scrolls the dock rather
    // than the pager it just opened.
    if (mouse.kind === 'down') this.dockFocused = true
    if (mouse.kind === 'scrollup' || mouse.kind === 'scrolldown') {
      panels.scrollBy(mouse.kind === 'scrollup' ? -3 : 3, sidebar, mouse.column)
      this.requestRender()
      return true
    }
    if (mouse.kind !== 'down') return true
    await this.applyPanelOutcome(panels.handleClick(mouse.row, mouse.column, sidebar))
    return true
  }

  /** Ask the daemon for one directory and hand it to the tree. */
  private async listExplorer(path: string): Promise<void> {
    const panels = this.panels
    if (panels === null) return
    await panels.browser.list(path)
  }

  /** Refresh the tree's git decorations. Failure is silent: a tree still lists files. */
  private async refreshExplorerStatus(): Promise<void> {
    await this.panels?.browser.status()
  }

  private async applyExplorerOutcome(outcome: ExplorerOutcome): Promise<void> {
    const panels = this.panels
    if (panels === null) return
    const panel = panels.explorer
    switch (outcome.kind) {
      case 'none':
        this.requestRender()
        return
      case 'close':
        this.closePanels()
        return
      case 'refresh':
        await panels.browser.refresh()
        return
      case 'expand':
        await this.listExplorer(outcome.path)
        return
      case 'stage': {
        const paneId = this.scmPaneId()
        if (paneId === null) return
        // Straight to the client, not through `this.call`: a stage that crossed into a
        // nested repository has a reason worth reading, and the status bar is showing
        // the tree's key hints while the Explorer is open.
        try {
          panel.status = (await this.options.client.call('git.stage', {
            cwd: panel.root,
            paths: [outcome.path]
          } as never)) as GitStatusResult
          panel.error = null
        } catch (error) {
          panel.fail(messageOf(error))
        }
        this.requestRender()
        return
      }
      case 'preview':
        // Always the dock, whatever `[sidebar] preview` says: that setting decides what
        // `⏎` means, and a click is the lighter gesture. See `ExplorerPanel.clickRow`.
        await this.applyPanelOutcome(panels.showPreview(outcome.path))
        await this.readPreview(outcome.path)
        return
      case 'menu':
        this.openTreeMenu(outcome.path, outcome.isDir)
        return
      case 'open':
        // `[sidebar] preview` decides whether `⏎` glances here or opens a pane. Off by
        // default, so the gesture keeps meaning exactly what it meant in phase 7.
        if (panels.previewOnEnter()) {
          await this.applyPanelOutcome(panels.showPreview(outcome.path))
          await this.readPreview(outcome.path)
          return
        }
        await this.openInPager(`${panel.root}/${outcome.path}`, panel.root, null)
        return
    }
  }

  /**
   * The Explorer's row menu — herdr-sidebar's `m`, and a right-click.
   *
   * `ContextMenu` already existed in `prompt.ts` for the workspace rows; this row sat in
   * `PARITY.md` as an orphan only because nothing had connected the widget to the tree.
   * Every entry is an action the tree could already perform, gathered into one place
   * for somebody who has not learned the keys.
   */
  private openTreeMenu(path: string, isDir: boolean): void {
    const sidebar = this.sidebarArea()
    const items = isDir
      ? [
          { label: 'Stage folder', id: 'stage' },
          { label: 'Open a shell here', id: 'shell' },
          { label: 'Search in folder', id: 'search' }
        ]
      : [
          { label: 'Open in $PAGER', id: 'open' },
          { label: 'Preview', id: 'preview' },
          { label: 'Open in $EDITOR', id: 'edit' },
          { label: 'Stage', id: 'stage' },
          { label: 'Diff', id: 'diff' }
        ]
    this.menu = {
      // Anchored at the dock's own column, so the menu opens over the thing it is about
      // rather than at a corner. `ContextMenu.area` clamps it back on screen.
      menu: new ContextMenu(items, { column: sidebar?.x ?? 0, row: 2 }),
      choose: async (id) => {
        const panels = this.panels
        if (panels === null) return
        const root = panels.explorer.root
        switch (id) {
          case 'stage':
            await this.applyExplorerOutcome({ kind: 'stage', path })
            return
          case 'open':
            await this.openInPager(`${root}/${path}`, root, null)
            return
          case 'preview':
            await this.applyPanelOutcome(panels.showPreview(path))
            await this.readPreview(path)
            return
          case 'edit': {
            // `$EDITOR` in a pane, never an editor of our own. PLAN.md's position, and
            // the reason `editor.rs`'s 1,157 lines have no counterpart here.
            const editor = process.env['EDITOR'] ?? process.env['VISUAL'] ?? 'vi'
            // An editor with no keyboard is worse than a pager with none.
            this.releaseDock()
            await this.call('pane.split', {
              direction: 'right',
              focus: true,
              command: editor,
              args: [`${root}/${path}`],
              cwd: root
            })
            return
          }
          case 'diff':
            await this.applyScmOutcome({ kind: 'diff', path, staged: false })
            return
          case 'shell':
            this.releaseDock()
            await this.call('pane.split', { direction: 'right', focus: true, cwd: `${root}/${path}` })
            return
          case 'search': {
            // Pre-fill the include box with the folder, which is the one thing a
            // right-click on a directory can do that a keystroke cannot say as briefly.
            panels.search.include = path
            await this.applyPanelOutcome(panels.contentSearch())
            return
          }
        }
      }
    }
    this.requestRender()
  }

  /**
   * A drawer row's context menu — PHASE-11's table, one row type at a time.
   *
   * The entries are `drawers.ts`'s, so the labels and the menu's shape live beside the
   * rows they belong to; what lives here is the calls, because every other daemon call
   * in this client lives here too.
   *
   * Three things this deliberately does **not** do:
   *
   * - **No second diff viewer.** Every `Show Changes` is `git show` in a pager pane,
   *   which is what `o` on a changed file has done since phase 7 and what phase 9
   *   re-examined and kept.
   * - **No second branch checkout.** `Checkout Branch` is `git.checkout`, the same RPC
   *   the picker uses, so a branch checked out from a drawer behaves exactly like one
   *   checked out from the header — remote-tracking names included.
   * - **No second way to remove a worktree.** `worktree.remove` has shipped since
   *   phase 5 and already refuses the primary tree and a tree with panes in it.
   */
  private openDrawerMenu(drawer: GitDrawerId, row: GitDrawerRow): void {
    const items = drawerMenu(row)
    if (items.length === 0) return
    const sidebar = this.sidebarArea()
    this.menu = {
      menu: new ContextMenu(items, { column: sidebar?.x ?? 0, row: 2 }),
      choose: async (id) => {
        await this.chooseDrawerAction(drawer, row, id)
      }
    }
    this.requestRender()
  }

  /**
   * Execute one menu entry.
   *
   * The decision — which RPC, and whether to ask first — is `drawerCommand`'s, in
   * `drawers.ts`, because it is a table and a table should be readable in one place
   * and testable without a dialog. This does the calls.
   */
  private async chooseDrawerAction(drawer: GitDrawerId, row: GitDrawerRow, id: string): Promise<void> {
    const panels = this.panels
    if (panels === null) return
    const command = drawerCommand(row, id)
    if (command === null) return
    switch (command.kind) {
      case 'copy': {
        // The one entry that never touches git. See `clipboard.ts` for why the message
        // says the copy may not have landed rather than claiming it did.
        panels.scm.report(copyToClipboard(this.options.write, command.text, command.what).message)
        this.requestRender()
        return
      }
      case 'show':
        await this.showInPager(command.args)
        return
      case 'checkout': {
        const paneId = this.scmPaneId()
        if (paneId === null) return
        await this.callScm('git.checkout', { paneId, branch: command.branch, remote: command.remote })
        await this.refreshExplorerStatus()
        await this.reloadDrawer(drawer)
        return
      }
      case 'worktree-open':
        this.releaseDock()
        await this.call('worktree.open', { path: command.path, target: 'workspace' })
        return
      case 'worktree-remove':
        this.askConfirm(command.confirm.title, command.confirm.detail, async () => {
          const result = (await this.options.client.call('worktree.remove', {
            path: command.path
          } as never)) as WorktreeRemoveResult
          const scm = this.panels?.scm
          if (scm !== undefined) {
            if (result.removed) scm.report(`removed ${command.name}`)
            else scm.fail(result.reason ?? 'the worktree was not removed')
          }
          await this.reloadDrawer(drawer)
        })
        this.requestRender()
        return
      case 'action': {
        if (command.confirm !== null) {
          // Nothing has run yet, and nothing will if this is cancelled: the call is
          // inside the dialog's callback, not before it.
          this.askConfirm(command.confirm.title, command.confirm.detail, async () => {
            await this.runDrawerAction(command.action, command.ref)
          })
          this.requestRender()
          return
        }
        if (command.pending !== undefined) {
          // Fetch is the one action that talks to a network. It cannot hang — `gitEnv`
          // makes a credential prompt impossible — but it can take a second, and a
          // panel that says nothing for a second looks like a dead keystroke.
          panels.scm.report(command.pending)
          this.requestRender()
        }
        await this.runDrawerAction(command.action, command.ref)
        return
      }
    }
  }

  /** Run a drawer action, adopt the status it returns, and say what git said. */
  private async runDrawerAction(action: GitDrawerActionId, ref: string): Promise<void> {
    const panels = this.panels
    const paneId = this.scmPaneId()
    if (panels === null || paneId === null) return
    try {
      const result = (await this.options.client.call('git.drawerAction', {
        paneId,
        action,
        ref
      } as never)) as GitDrawerActionResult
      if (this.panels !== panels) return
      panels.scm.adopt(result.status)
      panels.scm.report(result.message)
      // Whatever just happened changed history or the index, so every open drawer is
      // now describing the repository as it was. Re-read them, and nothing else.
      for (const id of panels.scm.drawers.expandedIds()) {
        panels.scm.drawers.reload(id)
        await this.fetchDrawer(id)
      }
      await this.refreshExplorerStatus()
      void this.refreshRepoSummaries(true)
    } catch (error) {
      if (this.panels === panels) panels.scm.fail(messageOf(error))
    }
    this.requestRender()
  }

  /** Re-read one drawer after something that only it can have noticed. */
  private async reloadDrawer(id: GitDrawerId): Promise<void> {
    const panels = this.panels
    if (panels === null || !panels.scm.drawers.isExpanded(id)) return
    panels.scm.drawers.reload(id)
    await this.fetchDrawer(id)
  }

  /**
   * The editor this terminal belongs to, resolved now.
   *
   * Never cached. `editor.ts` explains at length why a long-lived detached daemon
   * makes a remembered answer the wrong answer; the short version is that the terminal
   * a client is attached to is not the one that started the session.
   */
  private externalEditor(): ExternalEditor | null {
    return resolveExternalEditor(process.env, { configured: this.config.sidebar.openWith })
  }

  /**
   * Open a changed file where the user is already looking.
   *
   * In a VS Code (or Cursor, or Windsurf) integrated terminal this hands the file to
   * that window, at its first changed line. In a plain terminal there is nothing to
   * hand it to, and the gesture is left meaning exactly what it meant before — a click
   * selected the row, and `o` still opens the diff in a pager pane.
   *
   * The child is **detached with no stdio**. Both halves matter: inheriting our
   * terminal would let it paint over a full-screen TUI, and staying attached would tie
   * an editor that outlives the session to a process that does not.
   */
  private async openInExternalEditor(path: string, staged: boolean): Promise<void> {
    const panels = this.panels
    if (panels === null) return
    const editor = this.externalEditor()
    if (editor === null) {
      // **Not silent.** A click that does nothing and says nothing is a click the user
      // has to come and ask about, which is exactly what happened. `explainNoEditor`
      // tells the three causes apart — a plain terminal, an editor whose CLI is not
      // installed, and a typo in the config — and names the one line that fixes each.
      // Only `open-with = "off"` stays quiet, because that no-op was asked for.
      const why = explainNoEditor(process.env, { configured: this.config.sidebar.openWith })
      if (why !== null) panels.scm.report(why)
      this.requestRender()
      return
    }
    const root = panels.scm.status?.root ?? null
    if (root === null) return
    const paneId = this.scmPaneId()
    let line: number | null = null
    if (paneId !== null) {
      try {
        const result = (await this.options.client.call('git.firstChange', {
          paneId,
          path,
          staged
        } as never)) as GitFirstChangeResult
        line = result.line
      } catch {
        // The line is a nicety; losing it must not lose the file.
        line = null
      }
    }
    const file = `${root}/${path}`
    try {
      const child = spawn(editor.cli, [...editorArgs(file, line)], {
        detached: true,
        stdio: 'ignore',
        cwd: root
      })
      // A missing binary surfaces asynchronously, so it is caught here rather than by
      // the try. `resolveExternalEditor` already checked `PATH`, which makes this the
      // race where it was removed in between.
      child.on('error', (error) => {
        this.panels?.scm.fail(`could not start ${editor.cli}: ${messageOf(error)}`)
        this.requestRender()
      })
      child.unref()
      panels.scm.report(`opened in ${editor.name}${line === null ? '' : ` at line ${line}`}`)
    } catch (error) {
      panels.scm.fail(`could not start ${editor.cli}: ${messageOf(error)}`)
    }
    this.requestRender()
  }

  /** `git <args>` in a pane, which is where every diff in this project is read. */
  private async showInPager(args: readonly string[]): Promise<void> {
    this.releaseDock()
    await this.call('pane.split', {
      direction: 'right',
      focus: true,
      command: 'git',
      args: [...args],
      cwd: this.panels?.scm.status?.root ?? ''
    })
  }

  // -------------------------------------------------------------------------
  // Search
  // -------------------------------------------------------------------------

  private async applySearchOutcome(outcome: SearchOutcome): Promise<void> {
    const panels = this.panels
    if (panels === null) return
    switch (outcome.kind) {
      case 'none':
        this.requestRender()
        return
      case 'close':
        this.closePanels()
        return
      case 'files':
        await this.listSearchFiles()
        return
      case 'search':
        await this.runContentSearch()
        return
      case 'open': {
        // Search results are root-relative, and the root is whatever the daemon
        // resolved — the same one the tree is showing.
        const root = this.searchRoot()
        if (root === null) return
        await this.openInPager(`${root}/${outcome.path}`, root, outcome.line)
        return
      }
    }
  }

  /**
   * The root search results are relative to.
   *
   * Taken from whichever view already knows it, rather than asked for again: `fs.list`
   * and `search.files` both resolve the same way, so the tree's root and the search's
   * root are the same string.
   */
  private searchRoot(): string | null {
    const panels = this.panels
    if (panels === null) return null
    return panels.search.root ?? (panels.explorer.root !== '' ? panels.explorer.root : panels.scm.status?.root ?? null)
  }

  /** One call per open of quick open, not one per keystroke. See `search.ts`. */
  private async listSearchFiles(): Promise<void> {
    const panels = this.panels
    const paneId = this.scmPaneId()
    if (panels === null) return
    if (paneId === null) {
      panels.search.fail('no focused pane')
      this.requestRender()
      return
    }
    try {
      const result = (await this.options.client.call('search.files', { paneId } as never)) as SearchFilesResult
      if (this.panels === panels) {
        panels.search.root = result.root
        panels.search.adoptFiles(result)
      }
    } catch (error) {
      if (this.panels === panels) panels.search.fail(messageOf(error))
    }
    this.requestRender()
  }

  private async runContentSearch(): Promise<void> {
    const panels = this.panels
    const paneId = this.scmPaneId()
    if (panels === null) return
    const panel = panels.search
    if (paneId === null) {
      panel.fail('no focused pane')
      this.requestRender()
      return
    }
    const query = panel.query
    this.requestRender()
    try {
      const result = (await this.options.client.call('search.content', {
        paneId,
        query,
        matchCase: panel.options.matchCase,
        wholeWord: panel.options.wholeWord,
        regex: panel.options.regex,
        include: panel.include,
        exclude: panel.exclude
      } as never)) as SearchContentResult
      if (this.panels === panels) {
        panel.root = result.root
        panel.adoptResults(result, query)
      }
    } catch (error) {
      if (this.panels === panels) panel.fail(messageOf(error))
    }
    this.requestRender()
  }

  /** Open a file in the user's pager, at a line when there is one. See `pagerArgs`. */
  private async openInPager(file: string, cwd: string, line: number | null): Promise<void> {
    const pager = process.env['PAGER'] ?? 'less'
    // The pager is the thing you now want to type into: `less` with no keyboard is a
    // screenshot of a file.
    this.releaseDock()
    await this.call('pane.split', {
      direction: 'right',
      focus: true,
      command: pager,
      args: pagerArgs(pager, file, line),
      cwd
    })
  }

  /** The `»` in the status bar brings a collapsed sidebar back. */
  private async handleStatusClick(mouse: MouseEvent): Promise<boolean> {
    if (mouse.kind !== 'down' || this.statusRows() === 0) return false
    if (mouse.row !== this.rows - 1 || mouse.column > 2) return false
    if (this.showSidebar()) return false
    this.sidebarMode = 'full'
    this.invalidate()
    return true
  }

  private async handleChromeClick(mouse: MouseEvent): Promise<boolean> {
    // Only a press acts; a release or a drag over the chrome is swallowed so it does
    // not reach a pane whose coordinates it is not in.
    const sidebar = this.sidebarArea()
    const inSidebar = sidebar !== null && contains(sidebar, mouse.column, mouse.row)
    const inTabBar = this.hits.tabBarRow >= 0 && mouse.row === this.hits.tabBarRow
    if (!inSidebar && !inTabBar) return false
    // Right-click is a context menu, not a selection. Checked before the left-click
    // handling below so the two gestures never both fire on one row.
    if (inSidebar && mouse.button === 'right' && mouse.kind === 'down') {
      const workspaceId = this.hits.workspaceRows.get(mouse.row)
      if (workspaceId !== undefined) {
        this.menu = {
          menu: new ContextMenu(
            [
              { label: 'Rename', id: 'rename' },
              { label: 'New worktree…', id: 'new-worktree' },
              { label: 'Open worktree…', id: 'open-worktree' },
              { label: 'Remove worktree', id: 'remove-worktree' },
              { label: 'Close', id: 'close' }
            ],
            { column: mouse.column, row: mouse.row }
          ),
          choose: async (id) => {
            const workspace = workspaceById(this.state, workspaceId)
            if (workspace === null) return
            if (id === 'rename') {
              this.openRename('workspace', workspace.workspaceId, workspaceTitle(workspace))
              return
            }
            if (id === 'new-worktree' || id === 'open-worktree' || id === 'remove-worktree') {
              await this.beginWorktreeAction(id === 'new-worktree' ? 'new' : id === 'open-worktree' ? 'open' : 'remove', workspace.workspaceId)
              return
            }
            this.closeWorkspaceInteractive(workspace.workspaceId)
          }
        }
        this.requestRender()
      }
      return true
    }
    if (mouse.kind !== 'down') return true

    if (inSidebar) {
      // Checked before the row itself: the `x` sits on the row, and falling through
      // would focus the workspace instead of closing it.
      const toggle = this.hits.groupToggles.find((entry) => mouse.row === entry.y && mouse.column === entry.x)
      if (toggle !== undefined) {
        if (this.collapsedGroups.has(toggle.key)) this.collapsedGroups.delete(toggle.key)
        else this.collapsedGroups.add(toggle.key)
        this.requestRender()
        return true
      }
      const close = this.hits.workspaceCloseSpans.find(
        (entry) => mouse.row === entry.y && mouse.column >= entry.x && mouse.column < entry.end
      )
      if (close !== undefined) {
        this.closeWorkspaceInteractive(close.workspaceId)
        return true
      }
      // Before the agent row itself, for the same reason the `x` is checked before the
      // workspace row: the `±` sits on that row, and falling through would focus the
      // pane instead of showing what it changed.
      const review = this.hits.agentChangeSpans.find(
        (entry) => mouse.row === entry.y && mouse.column >= entry.x && mouse.column < entry.end
      )
      if (review !== undefined) {
        await this.openDiff({ paneId: review.paneId })
        return true
      }
      // E2: the `*` that already says there is uncommitted work here. Clicking it asks
      // the obvious next question, which is *what* is uncommitted.
      const dirty = this.hits.dirtySpans.find(
        (entry) => mouse.row === entry.y && mouse.column >= entry.x && mouse.column < entry.end
      )
      if (dirty !== undefined) {
        if (dirty.workspaceId !== this.state.activeWorkspaceId) {
          await this.call('workspace.focus', { workspaceId: dirty.workspaceId })
        }
        await this.openDiff()
        return true
      }
      // Clicking an agent jumps to it wherever it is: switch workspace, then focus
      // the pane. That is the whole point of listing agents you cannot currently see.
      const agent = this.hits.agentRows.get(mouse.row)
      if (agent !== undefined) {
        if (agent.workspaceId !== this.state.activeWorkspaceId) {
          await this.call('workspace.focus', { workspaceId: agent.workspaceId })
        }
        await this.call('pane.focus', { paneId: agent.paneId })
        return true
      }
      const tabId = this.hits.sidebarTabRows.get(mouse.row)
      if (tabId !== undefined) {
        await this.call('tab.focus', { tabId })
        return true
      }
      // `«` collapses the sidebar. Checked first: it sits on a row that may also be
      // part of the agents list.
      const collapse = this.hits.collapse
      if (collapse !== null && mouse.row === collapse.y && mouse.column >= collapse.x && mouse.column < collapse.end) {
        // `«` collapses to the rail, `»` on the rail expands again. The same corner,
        // the same click, reversible without hunting for a key.
        this.sidebarMode = this.sidebarMode === 'rail' ? 'full' : 'rail'
        this.invalidate()
        return true
      }
      const actions = this.hits.actionRow
      if (actions !== null && mouse.row === actions.row) {
        // Four targets on one row, checked in the order they are drawn: `menu` on the
        // right, `▤ files` and `± changes` in the middle, and anything else makes a
        // workspace — on a row labelled `new`, that is the likelier intent for a stray
        // click.
        const files = actions.files
        const changes = actions.changes
        const hit = (span: { x: number; end: number } | null): boolean =>
          span !== null && mouse.column >= span.x && mouse.column < span.end
        if (mouse.column >= actions.menuStart) this.openAppMenu(mouse.column, mouse.row)
        else if (hit(files)) await this.togglePanel('explorer')
        else if (hit(changes)) await this.openDiff()
        else await this.createWorkspaceInteractive()
        return true
      }
      if (mouse.row === this.hits.newWorkspaceRow) {
        await this.createWorkspaceInteractive()
        return true
      }
      const workspaceId = this.hits.workspaceRows.get(mouse.row)
      if (workspaceId !== undefined) await this.call('workspace.focus', { workspaceId })
      return true
    }
    if (this.hits.newTabSpan !== null && inTabBar) {
      const span = this.hits.newTabSpan
      if (mouse.column >= span.x && mouse.column < span.end) {
        this.openNewTabPrompt()
        return true
      }
    }
    const hit = this.hits.tabSpans.find((entry) => mouse.column >= entry.x && mouse.column < entry.end)
    if (hit) await this.call('tab.focus', { tabId: hit.tabId })
    return true
  }

  private scrollPane(paneId: string, kind: 'scrollup' | 'scrolldown'): void {
    const record = paneById(this.state, paneId)
    if (!record) return
    // herdr's `ui.mouse_scroll_lines`; our older `general.scroll-step`, when set, wins.
    const step = this.config.general.scrollStep > 0 ? this.config.general.scrollStep : this.config.ui.mouseScrollLines
    const offset = kind === 'scrollup' ? record.scrollOffset + step : Math.max(0, record.scrollOffset - step)
    void this.call('pane.scroll', { paneId, offsetFromBottom: offset })
  }

  /**
   * Deliver a paste as one write.
   *
   * A pane that turned on mode 2004 gets it bracketed, so its editor can tell a paste
   * from a very fast typist and skip auto-indent. A pane that did not gets the bytes
   * bare — sending brackets it never asked for would put `[200~` in its buffer.
   */
  private handlePaste(data: Uint8Array): void {
    const target = this.focusedView()
    if (!target) return
    const bracketed = target.view.snapshot?.keyboard?.bracketedPaste ?? false
    this.writeToSession(target.view.sessionId, bracketed ? encodeBracketedPaste(data) : data)
  }

  private sendToFocused(bytes: Uint8Array): void {
    const target = this.focusedView()
    if (!target) return
    this.writeToSession(target.view.sessionId, bytes)
  }

  private writeToSession(sessionId: string | null, bytes: Uint8Array): void {
    if (sessionId === null) return
    void this.options.client
      .call('session.write', { id: sessionId, ...encodeWritePayload(bytes) })
      .catch(() => {
        // A session that died between the keystroke and the write is not an error here;
        // its exit event is already on the way.
      })
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  /** The reference geometry the daemon needs for direction-sensitive actions. */
  private viewport(): { cols: number; rows: number } {
    const area = this.contentArea()
    return { cols: Math.max(1, area.width), rows: Math.max(1, area.height) }
  }

  private async call<M extends Parameters<DaemonClient['call']>[0]>(
    method: M,
    params: Parameters<DaemonClient['call']>[1]
  ): Promise<unknown> {
    try {
      const result = await this.options.client.call(method, params as never)
      await this.refreshState()
      return result
    } catch (error) {
      this.setStatus(messageOf(error))
      this.requestRender()
      return null
    }
  }

  /**
   * A command with an argument: herdr's indexed keys (`tab.switch:3`, `workspace.switch:3`,
   * `agent.focus:3`), a `[[keys.command]]` entry (`custom.command:0`), or a herdr action
   * herdr-ts has no surface for yet (`herdr.unported:copy_mode`).
   */
  private async runIndexedCommand(stem: string, argument: string): Promise<void> {
    const index = Number(argument) - 1
    switch (stem) {
      case 'tab.switch': {
        const workspace = activeWorkspace(this.state)
        if (workspace === null) return
        const target = tabsOf(this.state, workspace.workspaceId)[index]
        if (target !== undefined) await this.call('tab.focus', { tabId: target.tabId })
        return
      }
      case 'workspace.switch': {
        const target = this.state.workspaceOrder[index]
        if (target !== undefined) await this.call('workspace.focus', { workspaceId: target })
        return
      }
      case 'agent.focus': {
        const target = agentPanelOrder(this.state, this.config.ui.agentPanelSort)[index]
        if (target !== undefined) await this.call('pane.focus', { paneId: target.paneId })
        return
      }
      case 'custom.command': {
        // herdr's client shell holds the endpoint's command manifest and invokes by id,
        // so a binding from a config the daemon has since reloaded answers "stale".
        if (this.commandManifest === null) {
          const manifest = (await this.call('command.manifest', {})) as { commands: { command_id: string; index: number }[] } | null
          if (manifest === null) return
          this.commandManifest = manifest.commands
        }
        const entry = this.commandManifest.find((candidate) => candidate.index === Number(argument))
        if (entry === undefined) {
          this.setStatus('custom command manifest is stale; reload configuration')
          this.requestRender()
          return
        }
        const invoked = await this.call('command.invoke', { command_id: entry.command_id, ...(this.state.focusedPaneId === null ? {} : { pane_id: this.state.focusedPaneId }) })
        if (invoked === null) this.commandManifest = null
        return
      }
      case 'herdr.unported': {
        const pending = HERDR_KEY_ACTIONS[argument]?.pending ?? 'a later phase'
        this.setStatus(`keys.${argument} needs ${pending}`)
        this.requestRender()
        return
      }
    }
  }

  /** Run a command by name. Public so a test can drive the app without synthesising keys. */
  async runCommand(command: string): Promise<void> {
    const viewport = this.viewport()
    const workspace = activeWorkspace(this.state)
    const tab = activeTab(this.state)

    // Commands with an argument, from herdr's indexed keys and `[[keys.command]]`.
    const colon = command.indexOf(':')
    if (colon > 0) {
      await this.runIndexedCommand(command.slice(0, colon), command.slice(colon + 1))
      return
    }

    switch (command) {
      case 'pane.split-right':
        await this.split('horizontal')
        return
      case 'pane.split-down':
        await this.split('vertical')
        return
      case 'pane.close':
        if (this.state.focusedPaneId !== null) await this.call('pane.close', { paneId: this.state.focusedPaneId })
        return
      case 'pane.zoom':
        await this.call('pane.zoom', { mode: 'toggle' })
        return
      case 'pane.focus-left':
      case 'pane.focus-right':
      case 'pane.focus-up':
      case 'pane.focus-down':
        await this.call('pane.focus_direction', { direction: directionOf(command), viewport })
        return
      case 'pane.focus-next':
      case 'pane.focus-previous': {
        const ids = this.paneIds()
        if (ids.length === 0) return
        const index = ids.indexOf(this.state.focusedPaneId ?? '')
        const step = command === 'pane.focus-next' ? 1 : -1
        const next = ids[(((index < 0 ? 0 : index) + step + ids.length) % ids.length)]
        if (next !== undefined) await this.call('pane.focus', { paneId: next })
        return
      }
      case 'pane.resize-left':
      case 'pane.resize-right':
      case 'pane.resize-up':
      case 'pane.resize-down':
        await this.call('pane.resize', { direction: directionOf(command), viewport })
        return
      case 'pane.swap-left':
      case 'pane.swap-right':
      case 'pane.swap-up':
      case 'pane.swap-down':
        await this.call('pane.swap', { direction: directionOf(command), viewport })
        return
      case 'pane.scroll-up':
      case 'pane.scroll-down':
      case 'pane.scroll-bottom': {
        const paneId = this.state.focusedPaneId
        if (paneId === null) return
        const record = paneById(this.state, paneId)
        if (!record) return
        const page = Math.max(1, this.contentArea().height - 2)
        const step = this.config.general.scrollStep > 0 ? this.config.general.scrollStep : page
        const offset =
          command === 'pane.scroll-bottom'
            ? 0
            : command === 'pane.scroll-up'
              ? record.scrollOffset + step
              : Math.max(0, record.scrollOffset - step)
        await this.call('pane.scroll', { paneId, offsetFromBottom: offset })
        return
      }
      case 'tab.create':
        // herdr's `ui.prompt_new_tab_name` (on by default) asks for the name first.
        this.openNewTabPrompt()
        return
      case 'tab.close':
        if (tab) await this.call('tab.close', { tabId: tab.tabId })
        return
      case 'tab.next':
      case 'tab.previous': {
        if (!workspace) return
        const tabs = tabsOf(this.state, workspace.workspaceId)
        if (tabs.length === 0) return
        const index = tabs.findIndex((entry) => entry.tabId === workspace.activeTabId)
        const step = command === 'tab.next' ? 1 : -1
        const next = tabs[(((index < 0 ? 0 : index) + step + tabs.length) % tabs.length)]
        if (next) await this.call('tab.focus', { tabId: next.tabId })
        return
      }
      case 'workspace.create':
        await this.createWorkspaceInteractive()
        return
      case 'client.copy-mode': {
        const paneId = this.state.focusedPaneId
        if (paneId === null) return
        if (this.copy?.paneId === paneId) return
        const metrics = this.copyMetrics(paneId)
        if (metrics === null) return
        this.copy = new CopyMode(paneId, this.copyHost(paneId), metrics)
        this.requestRender()
        return
      }
      case 'client.new-worktree':
      case 'client.open-worktree':
      case 'client.remove-worktree':
        await this.beginWorktreeAction(command === 'client.new-worktree' ? 'new' : command === 'client.open-worktree' ? 'open' : 'remove', this.state.activeWorkspaceId)
        return
      case 'client.goto':
        this.goto = new GotoNavigator(this.state, this.repoSummaries, this.publicPaneIds)
        this.requestRender()
        return
      case 'client.key-help': {
        const custom = this.config.keys.commands
          .map((entry) => ({ label: entry.key.join(' / '), description: entry.description }))
          .filter((entry) => entry.label.length > 0)
        this.keyHelp = new KeyHelp(keyHelpGroups(resolveKeymap(this.config), prefixChords(this.config).map((chord) => describeChord(chord)), custom))
        this.requestRender()
        return
      }
      case 'client.settings': {
        const dialog = new SettingsDialog(this.config.themeName, this.shortcutRows(),
          (action, binding) => this.shortcutClash(action, binding), describeChord(prefixChords(this.config)[0] ?? 'C-b'))
        dialog.sound = { ...this.config.sound }
        dialog.toastDelivery = this.config.toast.delivery
        this.settings = dialog
        if (workspace !== null) {
          dialog.claudeModsWorkspaceId = workspace.workspaceId
          void this.options.client.call('claudeMods.status', { workspaceId: workspace.workspaceId })
            .then((status: ClaudeModsStatus) => {
              dialog.claudeMods = status
              if (this.settings === dialog) this.requestRender()
            })
            .catch(() => {
              dialog.claudeModsError = 'Could not read Claude mod status. Reopen Settings to retry.'
              if (this.settings === dialog) this.requestRender()
            })
        }
        this.requestRender()
        // Ask the daemon what is installed; the dialog draws a placeholder until it
        // answers, rather than blocking the keystroke that opened it.
        void this.options.client
          .call('integration.list', {})
          .then((result: IntegrationListResult) => {
            dialog.integrations = result.integrations
            if (this.settings === dialog) this.requestRender()
          })
          .catch(() => undefined)
        return
      }
      case 'workspace.rename': {
        if (workspace === null) return
        this.openRename('workspace', workspace.workspaceId, workspaceTitle(workspace))
        return
      }
      case 'tab.rename': {
        const active = activeTab(this.state)
        if (active === null) return
        this.openRename('tab', active.tabId, tabTitle(active))
        return
      }
      case 'pane.rename': {
        this.renameFocusedPane()
        return
      }
      case 'client.source-control': {
        await this.togglePanel('scm')
        return
      }
      case 'client.changes': {
        // A second press closes it, like every other toggle on the prefix.
        if (this.diff !== null) {
          this.closeDiff()
          this.requestRender()
          return
        }
        await this.openDiff()
        return
      }
      case 'client.explorer': {
        await this.togglePanel('explorer')
        return
      }
      case 'client.search': {
        await this.togglePanel('search')
        return
      }
      case 'workspace.close': {
        if (workspace === null) return
        this.closeWorkspaceInteractive(workspace.workspaceId)
        return
      }
      case 'workspace.next':
      case 'workspace.previous': {
        const order = this.state.workspaceOrder
        if (order.length === 0) return
        const index = order.indexOf(this.state.activeWorkspaceId ?? '')
        const step = command === 'workspace.next' ? 1 : -1
        const next = order[(((index < 0 ? 0 : index) + step + order.length) % order.length)]
        if (next !== undefined) await this.call('workspace.focus', { workspaceId: next })
        return
      }
      case 'workspace.move-previous':
      case 'workspace.move-next': {
        // `insertIndex` is the workspace's index after the move; the daemon clamps it.
        const index = this.state.workspaceOrder.indexOf(this.state.activeWorkspaceId ?? '')
        if (index < 0 || workspace === null) return
        const insertIndex = index + (command === 'workspace.move-next' ? 1 : -1)
        if (insertIndex < 0 || insertIndex >= this.state.workspaceOrder.length) return
        await this.call('workspace.move', { workspaceId: workspace.workspaceId, insertIndex })
        return
      }
      case 'tab.move-previous':
      case 'tab.move-next': {
        if (!workspace || !tab) return
        const tabs = tabsOf(this.state, workspace.workspaceId)
        const index = tabs.findIndex((entry) => entry.tabId === tab.tabId)
        const insertIndex = index + (command === 'tab.move-next' ? 1 : -1)
        if (index < 0 || insertIndex < 0 || insertIndex >= tabs.length) return
        await this.call('tab.move', { tabId: tab.tabId, insertIndex })
        return
      }
      case 'pane.edit-scrollback': {
        // herdr writes the scrollback to a temp file and opens `${EDITOR:-vi}` on it in
        // its popup, removing the file when the editor exits; the shell line is herdr's
        // (`src/platform/macos.rs` `scrollback_editor_argv`).
        const paneId = this.state.focusedPaneId
        if (paneId === null) return
        const written = (await this.call('pane.edit_scrollback', { paneId })) as PaneEditScrollbackResult | null
        if (written === null) return
        const script = `scrollback_file=${shellQuote(written.path)}; eval "\${EDITOR:-vi} \\"\\$scrollback_file\\""; status=$?; rm -f "$scrollback_file"; exit $status`
        await this.call('popup.open', { command: '/bin/sh', args: ['-c', script], title: 'scrollback' })
        return
      }
      case 'pane.clear': {
        // herdr's `clear_pane`: `pane.clear` on the focused pane; nothing is sent to the program.
        const paneId = this.state.focusedPaneId
        if (paneId !== null) await this.call('pane.clear', { paneId })
        return
      }
      case 'pane.focus-last': {
        // herdr's `last_pane`: the pane focused before this one, across workspaces and tabs.
        const target = this.previousPaneId
        if (target === null || target === this.state.focusedPaneId || paneById(this.state, target) === null) return
        await this.call('pane.focus', { paneId: target })
        return
      }
      case 'agent.previous':
      case 'agent.next': {
        // herdr's previous_agent / next_agent: through the agents card, in its order.
        const agents = agentPanelOrder(this.state, this.config.ui.agentPanelSort)
        if (agents.length === 0) return
        const current = agents.findIndex((entry) => entry.paneId === this.state.focusedPaneId)
        const next =
          current < 0
            ? command === 'agent.next' ? 0 : agents.length - 1
            : (current + (command === 'agent.next' ? 1 : agents.length - 1)) % agents.length
        const target = agents[next]
        if (target !== undefined) await this.call('pane.focus', { paneId: target.paneId })
        return
      }
      case 'client.open-notification-target': {
        await this.openNotificationTarget()
        return
      }
      case 'client.detach':
        this.options.onExit?.('detached')
        return
      case 'client.quit':
        this.options.onExit?.('quit')
        return
      case 'client.repaint':
        this.invalidate()
        this.setStatus('repaint')
        return
      case 'client.reload-config': {
        const result = await this.options.client.call('server.reload_config', {}).catch(() => null)
        if (result !== null) {
          this.applyConfig(result.config as Config, result.problems as readonly ConfigProblem[], result.errors)
          if (result.problems.length === 0 && result.errors.length === 0) {
            this.setStatus(`config reloaded (${result.paneCount} panes kept)`)
          }
        }
        this.requestRender()
        return
      }
      case 'client.toggle-sidebar':
        // The key still means "all the columns, or none" — the rail is the `«`'s job.
        this.sidebarMode = this.sidebarMode === 'hidden' ? 'full' : 'hidden'
        this.invalidate()
        return
      case 'client.workspace-picker':
        this.mode = 'navigate'
        this.resizePrefix = false
        this.navigateCursor = this.state.activeWorkspaceId ?? this.state.workspaceOrder[0] ?? null
        this.requestRender()
        return
      case 'client.resize-mode':
        if (this.mode === 'resize') {
          this.exitMode()
          return
        }
        this.mode = 'resize'
        this.navigateCursor = null
        this.requestRender()
        return
      case 'navigate.workspace-up':
      case 'navigate.workspace-down':
        if (this.mode !== 'navigate') return
        this.moveNavigateCursor(command === 'navigate.workspace-up' ? -1 : 1)
        return
      case 'client.collapse-sidebar':
        // herdr's `toggle_sidebar`: collapse to `ui.sidebar_collapsed_mode`, or expand.
        this.sidebarMode = this.sidebarMode === 'full' ? this.collapsedSidebarMode() : 'full'
        this.invalidate()
        return
      case 'client.send-prefix':
        // Handled where the prefix is consumed; reaching here means it was bound
        // directly, which would send the prefix to a pane that never saw one.
        return
      default:
        this.setStatus(`unknown command: ${command}`)
        this.requestRender()
    }
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------

  resize(cols: number, rows: number): void {
    if (cols === this.cols && rows === this.rows) return
    this.cancelDockDrag()
    this.cols = Math.max(1, cols)
    this.rows = Math.max(1, rows)
    this.front.resize(this.cols, this.rows)
    this.back.resize(this.cols, this.rows)
    // The terminal cleared its own screen on resize; nothing in `front` is trustworthy.
    this.invalidate()
  }

  /** Force the next frame to be a full repaint and schedule it. */
  invalidate(): void {
    this.forceRepaint = true
    // The terminal's cursor is wherever the resize or the repaint left it; re-state it.
    this.lastCursor = null
    for (const view of this.views.values()) view.dirty = true
    this.requestRender()
  }

  requestRender(): void {
    if (this.closed || this.options.autoRender === false) return
    if (this.renderScheduled !== null) return
    if (this.rendering) {
      this.renderPending = true
      return
    }
    const timer = setTimeout(() => {
      this.renderScheduled = null
      void this.render()
    }, FRAME_INTERVAL_MS)
    timer.unref()
    this.renderScheduled = timer
  }

  private setStatus(text: string): void {
    this.status = text
    // Without a redraw a message set on an idle screen never appeared (the worktree
    // guards were invisible until something else repainted).
    this.requestRender()
  }

  /** Compose, diff, encode, write. Returns what the frame cost. */
  async render(): Promise<FrameStats> {
    if (this.closed) return emptyStats()
    if (this.rendering) {
      this.renderPending = true
      return this.lastFrame ?? emptyStats()
    }
    this.rendering = true
    const started = performance.now()

    try {
      const visible = this.visiblePanes()
      this.reportViewport()
      const fetched = await this.syncVisiblePanes(visible) + await this.syncPopup()
      const fetchMs = performance.now() - started

      const paintStarted = performance.now()
      this.back.clear()
      this.hits = emptyHitRegions()
      let composed = 0
      let cursor: { x: number; y: number; visible: boolean } | null = null

      const zoomed = activeTab(this.state)?.zoomed ?? false
      const framed = this.paneBorders(visible.length)
      this.revealing = false
      this.scrollTracks.clear()
      for (const entry of visible) {
        const view = this.views.get(entry.paneId)
        const record = paneById(this.state, entry.paneId)
        if (!view || !record) continue
        const inner = framed
          ? renderBlock(this.back, entry.rect, {
              borders: BORDER_ALL,
              // Focus is signalled by color alone, not by a different glyph set: a
              // style-only change diffs to the same cells with new SGR, where swapping
              // box-drawing characters would repaint every border cell on every move.
              chars: this.borderChars(),
              borderStyle: entry.focused ? this.palette.focusBorder : this.palette.idleBorder,
              title: this.borderTitle(record),
              titleStyle: this.palette.paneTitle,
              // The agent badge goes on the right of the border, where ZOOM goes —
              // and ZOOM wins when both apply, because a zoomed pane is a layout
              // state the user needs to know how to undo.
              ...this.paneRightTitle(record, zoomed && entry.focused)
            })
          : entry.rect
        if (framed) {
          renderPaneButtons(
            this.back,
            entry.rect,
            entry.paneId,
            this.palette,
            this.hits,
            entry.focused,
            this.config.ui.paneButtons,
            { column: this.hoverColumn, row: this.hoverRow }
          )
        }
        if (inner.width <= 0 || inner.height <= 0) continue
        if (view.snapshot) {
          const term = this.terminalRect(inner, view.snapshot)
          blitSnapshot(this.back, term, view.snapshot)
          if (term.width < inner.width) {
            this.renderGutter(entry.paneId, inner, term, view.snapshot, record, entry.focused)
          }
          if (this.selection !== null && this.selection.paneId === entry.paneId) this.renderSelection(term, view.snapshot, record)
          if (this.linkHover !== null && this.linkHover.paneId === entry.paneId) {
            for (let x = this.linkHover.x0; x < this.linkHover.x1; x++) {
              const cell = this.back.get(x, this.linkHover.y)
              this.back.setCell(x, this.linkHover.y, cell.char, cell.width, cell.fg, cell.bg, cell.attrs | ATTR_UNDERLINE)
            }
          }
          if (this.copy !== null && this.copy.paneId === entry.paneId) this.copy.render(this.back, term, this.palette)
          else if (entry.focused) {
            cursor = snapshotCursor(term, view.snapshot)
            // herdr's `experimental.reveal_hidden_cursor_for_cjk_ime`: keep the native
            // cursor at the anchor of an agent that hid it, so an IME candidate window
            // follows the text; the top-left when the pane reports none.
            if (this.revealsCursorFor(record)) cursor = cursor === null ? { x: inner.x, y: inner.y, visible: true } : { ...cursor, visible: true }
          }
        } else {
          renderParagraph(this.back, inner, [{ spans: [span('…', DEFAULT_STYLE)] }])
        }
        composed++
      }

      const sidebar = this.sidebarArea()
      if (sidebar !== null) {
        if (this.panels !== null) {
          const area = this.panelArea() ?? sidebar
          this.panels.browser.setVisible(true, this.panels.active() === 'preview' ? this.panels.previewWidth(area) : 0)
          void this.panels.browser.restoreActivity()
          this.panels.render(this.back, area, this.palette, this.dockFocused)
          if (this.panels.active() === 'preview' && sidebar.height > 1) {
            const edge = this.dockRight() ? sidebar.x : sidebar.x + sidebar.width - 1
            this.back.fill({ x: edge, y: sidebar.y + 1, width: 1, height: sidebar.height - 1 }, '│', this.palette.idleBorder)
            this.back.writeString(edge, sidebar.y + Math.floor(sidebar.height / 2), GRIP_VERTICAL, this.palette.idleBorder, edge + 1)
          }
        } else if (this.sidebarMode === 'rail') {
          renderSidebarRail(this.back, sidebar, this.state, this.palette, this.hits, this.sidebarHoverRow())
        } else {
          renderSidebar(this.back, sidebar, this.state, this.palette, this.hits, {
            hoverRow: this.sidebarHoverRow(),
            hoverEnabled: this.config.general.mouseHover,
            dockRight: this.dockRight(),
            summaries: this.repoSummaries,
            agentSort: this.config.ui.agentPanelSort,
            navigateCursor: this.mode === 'navigate' ? this.navigateCursor : null,
            worktreeGroups: this.worktreeGroups,
            collapsedGroups: this.collapsedGroups,
            rows: this.config.ui.sidebarRows
          })
          // herdr's accent drop line, where a dragged workspace would land.
          const drop = this.rowDrag
          if (drop !== null && drop.moved && drop.line >= sidebar.y && drop.line < sidebar.y + sidebar.height) {
            // Above the first workspace the only row is the `spaces` header: keep its
            // label and `⌕ find`, and draw the line between them.
            const onHeader = drop.line === sidebar.y
            const x0 = onHeader ? sidebar.x + ' spaces '.length : sidebar.x + 1
            const x1 = onHeader && this.hits.findButton !== null ? this.hits.findButton.x - 1 : sidebar.x + sidebar.width - 1
            this.back.writeString(x0, drop.line, '─'.repeat(Math.max(0, x1 - x0)),
              { ...this.palette.focusBorder, bg: this.palette.card.bg }, x1)
          }
        }
      }
      // Grips last among the pane chrome, so they sit on top of the borders they
      // belong to rather than being overwritten by the next pane's block.
      const activeForGrips = activeTab(this.state)
      if (activeForGrips !== null && !activeForGrips.zoomed) {
        renderDividerGrips(
          this.back,
          splitBorders(toLayoutNode(activeForGrips.layout), this.contentArea()),
          this.palette,
          this.hits
        )
      }
      const tabBar = this.tabBarArea()
      if (tabBar !== null) {
        const right = this.tabBarRight
        renderTabBar(this.back, tabBar, this.state, this.palette, this.hits, right === null ? undefined : {
          segments: right.segments(zoomed),
          separator: right.separatorText()
        })
      }
      // herdr's popup floats over the panes and under every dialog, and has the cursor.
      const popupBox = this.popupGeometry()
      if (popupBox !== null && this.popupView !== null) {
        const { outer, inner } = popupBox
        drawPanel(this.back, outer, this.palette)
        const title = ` ${this.state.popup?.title ?? 'popup'} `
        this.back.writeString(outer.x + 2, outer.y, truncate(title, Math.max(0, outer.width - 4)), { ...this.palette.focusBorder, attrs: this.palette.focusBorder.attrs | ATTR_BOLD }, outer.x + outer.width - 2)
        if (this.popupView.snapshot !== null) {
          blitSnapshot(this.back, inner, this.popupView.snapshot)
          cursor = snapshotCursor(inner, this.popupView.snapshot)
        } else {
          cursor = null
        }
      }
      // The Changes overlay draws over the panes and the dock, and under every dialog:
      // a confirm or a prompt raised from it has to be readable on top of it.
      if (this.diff !== null) {
        const area = diffArea(this.cols, this.rows)
        renderBlock(this.back, area, {
          borders: BORDER_ALL,
          chars: this.borderChars(),
          borderStyle: this.palette.focusBorder
        })
        this.diff.render(
          this.back,
          { x: area.x + 1, y: area.y + 1, width: area.width - 2, height: area.height - 2 },
          this.palette
        )
      }
      // The dialog draws last, over everything: that is what makes it modal on a
      // screen that has no z-order of its own.
      if (this.settings !== null) {
        const area = settingsArea(this.cols, this.rows)
        renderBlock(this.back, area, {
          borders: BORDER_ALL,
          chars: this.borderChars(),
          borderStyle: this.palette.focusBorder
        })
        this.settings.render(this.back, { x: area.x + 1, y: area.y + 1, width: area.width - 2, height: area.height - 2 }, this.palette)
      }
      if (this.goto !== null) {
        this.goto.update(this.state, this.repoSummaries, this.publicPaneIds)
        this.goto.render(this.back, this.cols, this.rows, this.palette)
      }
      if (this.keyHelp !== null) this.keyHelp.render(this.back, this.cols, this.rows, this.palette)
      if (this.worktreeDialog !== null) {
        const at = this.worktreeDialog.render(this.back, this.cols, this.rows, this.palette)
        cursor = at === null ? null : { ...at, visible: true }
      }
      if (this.prompt !== null) {
        const area = promptArea(this.cols, this.rows)
        renderBlock(this.back, area, {
          borders: BORDER_ALL,
          chars: this.borderChars(),
          borderStyle: this.palette.focusBorder
        })
        this.prompt.dialog.render(this.back, area, this.palette)
      }
      if (this.menu !== null) {
        const area = this.menu.menu.area(this.cols, this.rows)
        renderBlock(this.back, area, {
          borders: BORDER_ALL,
          chars: this.borderChars(),
          borderStyle: this.palette.focusBorder
        })
        this.menu.menu.render(this.back, area, this.palette)
      }
      if (this.branches !== null) {
        const area = this.branches.area(this.cols, this.rows)
        renderBlock(this.back, area, {
          borders: BORDER_ALL,
          chars: this.borderChars(),
          borderStyle: this.palette.focusBorder
        })
        this.branches.render(this.back, area, this.palette)
      }
      if (this.confirm !== null) {
        const area = confirmArea(this.cols, this.rows)
        renderBlock(this.back, area, {
          borders: BORDER_ALL,
          chars: this.borderChars(),
          borderStyle: this.palette.agent['blocked'] ?? this.palette.focusBorder
        })
        this.confirm.render(this.back, area, this.palette)
      }
      // herdr's toasts sit over the panes and under the dialogs above them.
      this.toastRect = null
      const toast = this.toasts.current()
      if (toast !== null) this.toastRect = renderNotificationCard(this.back, { x: 0, y: 0, width: this.cols, height: this.rows - this.statusRows() }, toast, toast.position ?? this.config.toast.herdrPosition, this.palette)
      if (this.clipboardToastUntil > Date.now()) renderClipboardToast(this.back, this.contentArea(), '● copied to clipboard', this.config.toast.clipboardPosition, this.palette)
      if (this.statusRows() > 0) {
        renderStatusBar(
          this.back,
          { x: 0, y: this.rows - 1, width: this.cols, height: 1 },
          { ...this.statusContent(), button: '? keys' },
          this.palette,
          this.hits
        )
      }

      const spans: DiffSpan[] = this.forceRepaint ? fullSpans(this.back) : diffBuffers(this.front, this.back)
      let placed = cursor ?? { x: 0, y: Math.max(0, this.rows - 1), visible: false }
      // herdr's `ui.host_cursor`: `drawn` paints the cursor into its cell and keeps the
      // terminal's own hidden; `auto` does that only under WSL, where the native one lags.
      if (placed.visible && this.drawsCursor()) {
        const cell = this.back.get(placed.x, placed.y)
        cell.attrs ^= ATTR_INVERSE
        this.back.set(placed.x, placed.y, cell)
        placed = { ...placed, visible: false }
      }
      const cursorKey = `${placed.x},${placed.y},${placed.visible ? 1 : 0}`

      // Nothing changed and the cursor has not moved: write nothing at all. Without
      // this an idle client still emits a hide/move/show bracket sixty times a second.
      let payload = ''
      if (spans.length > 0 || cursorKey !== this.lastCursor) {
        payload = encodeFrame(this.back, spans, {
          ...(this.options.synchronizedOutput === true ? { synchronizedOutput: true } : {}),
          cursor: placed
        })
        // The IME anchor's shape (DECSCUSR), sent when the reveal starts; the default
        // shape comes back when it stops.
        const shape = this.revealing ? CURSOR_SHAPES[this.config.experimental.cjkImeCursorShape] : 0
        if (shape !== this.lastCursorShape) {
          payload += `\u001b[${shape} q`
          this.lastCursorShape = shape
        }
        this.options.write(payload)
      }
      this.lastCursor = cursorKey

      this.front.copyFrom(this.back)
      this.forceRepaint = false

      const stats: FrameStats = {
        durationMs: performance.now() - started,
        fetchMs,
        paintMs: performance.now() - paintStarted,
        bytes: Buffer.byteLength(payload, 'utf8'),
        spans: spans.length,
        cells: spans.reduce((total, s) => total + (s.end - s.x), 0),
        panesComposed: composed,
        snapshotsFetched: fetched
      }
      this.lastFrame = stats
      return stats
    } finally {
      this.rendering = false
      if (this.renderPending) {
        this.renderPending = false
        this.requestRender()
      }
    }
  }

  /**
   * What sits on the right of a pane's border.
   *
   * ZOOM beats the agent badge deliberately: a zoomed pane hides its siblings, and a
   * user who cannot see why needs the word more than they need the agent's state,
   * which the sidebar is showing them anyway.
   */
  private borderTitle(record: PaneRecord): string {
    // herdr's `ui.show_agent_labels_on_pane_borders`: an unnamed pane running an agent
    // is titled by the agent rather than by its program's own title.
    if (this.config.ui.showAgentLabelsOnPaneBorders && (record.label ?? '') === '' && (record.agent ?? null) !== null) {
      return record.agent as string
    }
    return paneTitle(record)
  }

  /** Whether the focused pane's hidden cursor is revealed for an IME this frame. */
  private revealing = false
  private lastCursorShape = 0

  private revealsCursorFor(record: PaneRecord): boolean {
    this.revealing = false
    const experimental = this.config.experimental
    if (!experimental.revealHiddenCursorForCjkIme) return false
    const list = experimental.cjkImeAgents.map((name) => name.toLowerCase()).filter((name) => (CJK_IME_AGENT_NAMES as readonly string[]).includes(name))
    if (experimental.cjkImeAgents.length > 0) {
      // A list with no valid names applies to nothing, as herdr's.
      const agent = (record.agent ?? '').toLowerCase()
      if (list.length === 0 || !list.includes(agent)) return false
    }
    this.revealing = true
    return true
  }

  private drawsCursor(): boolean {
    const mode = this.config.ui.hostCursor
    if (mode === 'drawn') return true
    if (mode === 'native') return false
    return process.platform === 'linux' && (process.env['WSL_DISTRO_NAME'] !== undefined || process.env['WSL_INTEROP'] !== undefined)
  }

  private paneRightTitle(
    record: PaneRecord,
    zoomed: boolean
  ): { rightTitle?: string; rightTitleStyle?: Style } {
    if (zoomed) return { rightTitle: 'ZOOM', rightTitleStyle: this.palette.focusBorder }
    const badge = agentBadge(record)
    if (badge === null) return {}
    const style = this.palette.agent[record.agentStatus as string]
    return { rightTitle: badge, ...(style === undefined ? {} : { rightTitleStyle: style }) }
  }

  private statusContent(): StatusContent {
    const mode = this.modeBar()
    if (mode !== null) return { left: '', right: '', mode }
    const workspace = activeWorkspace(this.state)
    const tab = activeTab(this.state)
    const panes = tab === null ? 0 : countLayout(tab.layout)
    // The focused pane's agent, spelled out rather than glyphed: there is room here,
    // and the status bar is where a user looks to find out what a glyph meant.
    const focused = paneById(this.state, this.state.focusedPaneId)
    const agent =
      focused === null || focused.agent === null || focused.agent === undefined || focused.agentStatus == null
        ? ''
        : `${focused.agent}: ${focused.agentStatus}`
    const left = [
      this.showSidebar() ? 'leap-chorus' : '» leap-chorus',
      workspace === null ? '' : `[${workspace.number}]`,
      tab === null ? '' : `${tab.number}`,
      `${panes} pane${panes === 1 ? '' : 's'}`,
      tab?.zoomed === true ? '[zoom]' : '',
      agent
    ]
      .filter((part) => part.length > 0)
      .join('  ')
    const right = this.prefixArmed
      ? 'PREFIX'
      : this.branches !== null
        ? BRANCH_HINT
        : // Above the dock's hint, because the overlay is above the dock: while it is
          // open its keys are the ones that work, and the dock's would be a lie.
          this.diff !== null
          ? DIFF_HINT
          : this.panels !== null && this.dockFocused
            ? this.panels.hint()
      : this.status.length > 0
        ? this.status
        : `drag to copy · right-click a workspace · ${describeChord(prefixChords(this.config)[0] ?? 'C-b')} for keys`
    return { left, right }
  }

  /** herdr's mode bar (`render_mode_bar`), with herdr's words. */
  private modeBar(): NonNullable<StatusContent['mode']> | null {
    if (this.mode === 'navigate') {
      const help = this.keymap.table.list().find((entry) => entry.dispatch === 'prefix' && entry.action === HERDR_KEY_ACTIONS['help']?.command)
      const helpKey = help === undefined ? '?' : (help.chord.char ?? help.chord.name)
      const cursor = this.state.workspaces.find((candidate) => candidate.workspaceId === this.navigateCursor)
      const where = this.showSidebar() || cursor === undefined ? '' : `  → [${cursor.number}] ${workspaceTitle(cursor)}`
      return { label: 'NAVIGATE', style: { ...this.palette.status, attrs: this.palette.status.attrs | ATTR_INVERSE }, hint: `esc back  ↑/↓ workspace  tab pane  ${helpKey} keybinds${where}` }
    }
    if (this.copy !== null && !this.prefixArmed) return { label: 'COPY', style: { ...this.palette.status, attrs: this.palette.status.attrs | ATTR_INVERSE }, hint: this.copy.hint() }
    if (this.mode === 'resize') return { label: 'RESIZE', style: this.palette.mauve, hint: ' h/l width  j/k height  esc done' }
    return null
  }

  /**
   * herdr's `resolve_popup_geometry`: sizes are cells or a percentage of the pane area,
   * half of it by default, at least 6×4, centred; the terminal is one column narrower
   * than the box's inside when there is room, as herdr's is.
   */
  private popupGeometry(): { outer: Rect; inner: Rect } | null {
    const popup = this.state.popup
    if (popup === null || popup === undefined) return null
    return popupBox(popup, this.contentArea())
  }

  /** The pane area last reported to the daemon (`client.viewport`). */
  private reportedArea = { cols: 0, rows: 0 }

  /**
   * Tell the daemon how large the pane area is, so a popup's process starts at the size
   * its box will have: a program that reads the terminal size once at startup (less,
   * an editor) can miss the resize that would otherwise follow the spawn.
   */
  private reportViewport(): void {
    const area = this.contentArea()
    if (area.width === this.reportedArea.cols && area.height === this.reportedArea.rows) return
    this.reportedArea = { cols: area.width, rows: area.height }
    void this.options.client.call('client.viewport', { cols: area.width, rows: area.height }).catch(() => undefined)
  }

  /** The popup's resize and snapshot, as `syncVisiblePanes` does for panes. */
  private async syncPopup(): Promise<number> {
    const view = this.popupView
    const box = this.popupGeometry()
    if (view === null || box === null || view.sessionId === null) return 0
    const sessionId = view.sessionId
    if (box.inner.width !== view.cols || box.inner.height !== view.rows) {
      view.cols = box.inner.width
      view.rows = box.inner.height
      view.dirty = true
      await this.options.client.call('session.resize', { id: sessionId, cols: Math.max(1, view.cols), rows: Math.max(1, view.rows) }).catch(() => undefined)
    }
    if (!view.dirty || view.fetching) return 0
    view.fetching = true
    try {
      const result = await this.options.client.call('session.snapshot', { id: sessionId })
      if (this.popupView === view) {
        view.snapshot = result.snapshot
        view.dirty = false
      }
    } catch {
      // Gone: its exit event closes the popup.
    } finally {
      view.fetching = false
    }
    return 1
  }

  /**
   * Bring visible panes up to date: push geometry changes, pull snapshots.
   *
   * Only visible panes. This is the early exit PHASE-2 criterion 8 measures — a hidden
   * pane is never resized to a layout it is not in and never snapshotted.
   */
  private async syncVisiblePanes(visible: readonly VisiblePane[]): Promise<number> {
    const work: Array<Promise<void>> = []
    const framed = this.paneBorders(visible.length)
    for (const entry of visible) {
      const view = this.views.get(entry.paneId)
      if (!view || view.sessionId === null) continue
      const record = paneById(this.state, entry.paneId)
      if (record?.exited === true) continue
      const inner = this.terminalRect(framed ? innerOf(entry.rect) : entry.rect, view.snapshot)
      const cols = Math.max(1, inner.width)
      const rows = Math.max(1, inner.height)
      if (cols !== view.cols || rows !== view.rows) {
        view.cols = cols
        view.rows = rows
        view.dirty = true
        const sessionId = view.sessionId
        work.push(
          this.options.client.call('session.resize', { id: sessionId, cols, rows }).then(
            () => undefined,
            () => undefined
          )
        )
      }
    }
    if (work.length > 0) await Promise.all(work)

    const fetches: Array<Promise<void>> = []
    for (const entry of visible) {
      const view = this.views.get(entry.paneId)
      if (!view || !view.dirty || view.fetching || view.sessionId === null) continue
      const sessionId = view.sessionId
      view.fetching = true
      fetches.push(
        this.options.client.call('session.snapshot', { id: sessionId }).then(
          (result) => {
            view.snapshot = result.snapshot
            view.dirty = false
            view.fetching = false
          },
          () => {
            // A failed fetch leaves the pane dirty, so the next frame tries again
            // rather than showing stale cells until the pane happens to print.
            view.fetching = false
          }
        )
      )
    }
    if (fetches.length > 0) await Promise.all(fetches)
    return fetches.length
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    for (const timer of this.pendingNotifications.values()) clearTimeout(timer)
    this.pendingNotifications.clear()
    this.tabBarRight?.dispose()
    this.tabBarRight = null
    for (const panels of this.panePanels.values()) panels.browser.dispose()
    this.panePanels.clear()
    if (this.renderScheduled) clearTimeout(this.renderScheduled)
    this.renderScheduled = null
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
    // A retained mouse prefix must not outlive the session that saw it.
    this.decoder.reset()
    this.unsubscribe?.()
    this.unsubscribe = null
  }

  /** Kill every pane in the session. Used by an explicit quit and by tests. */
  async killAll(): Promise<void> {
    const sessions = this.state.panes.flatMap((pane) => (pane.sessionId === null ? [] : [pane.sessionId]))
    await Promise.all(
      sessions.map((id) => this.options.client.call('session.kill', { id }).catch(() => undefined))
    )
  }
}

function countLayout(node: WireLayoutNode): number {
  return node.type === 'pane' ? 1 : countLayout(node.first) + countLayout(node.second)
}

function directionOf(command: string): 'left' | 'right' | 'up' | 'down' {
  if (command.endsWith('-left')) return 'left'
  if (command.endsWith('-right')) return 'right'
  if (command.endsWith('-up')) return 'up'
  return 'down'
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function emptyStats(): FrameStats {
  return { durationMs: 0, fetchMs: 0, paintMs: 0, bytes: 0, spans: 0, cells: 0, panesComposed: 0, snapshotsFetched: 0 }
}

/** The content rect inside a pane's single-cell border. */
/**
 * Open a URL the way herdr does (`open` on macOS, `xdg-open` elsewhere). `$BROWSER`,
 * when set, is used instead — the convention xdg-open itself follows.
 */
function openUrl(url: string): void {
  const browser = process.env['BROWSER']
  const command = browser !== undefined && browser.length > 0 ? browser : process.platform === 'darwin' ? 'open' : 'xdg-open'
  try {
    const child = spawn(command, [url], { detached: true, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
  } catch {
    // No opener: nothing to do.
  }
}

function orderPoints(a: { row: number; col: number }, b: { row: number; col: number }): [{ row: number; col: number }, { row: number; col: number }] {
  return a.row < b.row || (a.row === b.row && a.col <= b.col) ? [a, b] : [b, a]
}

export function innerOf(paneRect: Rect): Rect {
  return {
    x: paneRect.x + 1,
    y: paneRect.y + 1,
    width: Math.max(0, paneRect.width - 2),
    height: Math.max(0, paneRect.height - 2)
  }
}

function describeKey(key: Key): string {
  if (key.name === 'char' && key.char !== undefined) return key.char
  if (key.name === 'f') return `F${key.fn ?? 0}`
  return key.name
}

/** The tab whose layout holds a pane, or null. */
function tabContaining(state: SessionStateSnapshot, paneId: string): TabRecord | null {
  const holds = (node: TabRecord['layout']): boolean =>
    node.type === 'pane' ? node.paneId === paneId : holds(node.first) || holds(node.second)
  return state.tabs.find((tab) => holds(tab.layout)) ?? null
}

/** DECSCUSR codes for `experimental.cjk_ime_cursor_shape`. */
const CURSOR_SHAPES: Readonly<Record<Config['experimental']['cjkImeCursorShape'], number>> = {
  block: 1,
  steady_block: 2,
  underline: 3,
  steady_underline: 4,
  bar: 5,
  steady_bar: 6
}
