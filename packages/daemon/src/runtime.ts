/**
 * Where the pure session model meets real terminals.
 *
 * `@leap-chorus/core` decides *what* should happen — a pane appears here, that one is
 * gone — and says so in effects. This file is the only thing that carries them out: it
 * spawns PTYs, kills them, binds session ids back onto panes, and writes the model to
 * disk. Nothing above it knows about `node-pty`, and nothing below it knows about
 * workspaces.
 *
 * ## Why the daemon owns the model at all
 *
 * Workspaces, tabs and panes are shared session organization. Two clients attached to
 * one daemon have to agree about them the way they agree about what a pane printed, and
 * the model has to outlive any one client — which is the whole reason the daemon exists.
 * So the model is here, mutated through RPC, and broadcast as a revision number that
 * clients pull against.
 *
 * Presentation stays out. This file never learns a screen size; pane geometry is pushed
 * by whichever client is drawing, through the `session.resize` it already had.
 */

import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  AppState,
  RandomIds,
  applyAction,
  paneIds,
  restoreState,
  serializeState,
  popupBox,
  type Action,
  type ActionResult,
  type AppStateOptions,
  type Effect,
  type LayoutNode,
  type Pane
} from '@leap-chorus/core'
import type {
  ClaudeModsStatus,
  PaneRecord,
  PopupRecord,
  SessionStateSnapshot,
  TabRecord,
  WireLayoutNode,
  WorkspaceRecord
} from '@leap-chorus/protocol'
import { AgentDetector, type HookReport, type PaneDetectionInput } from '@leap-chorus/detect'
import { writeFileDurable } from './durable.js'
import type { SessionManager } from './sessions.js'
import { CLAUDE_MODS, type ClaudeMods } from './integration/claude-mods.js'
import { PublicIds } from './herdr-api/ids.js'

/** Size a pane's PTY is created at, before a client tells us its real geometry. */
export const INITIAL_PANE_COLS = 80
export const INITIAL_PANE_ROWS = 24

/** How long to wait after a change before writing the session file. */
export const PERSIST_DEBOUNCE_MS = 250

/**
 * How often agent detection runs.
 *
 * 750 ms is orca's tracked-pane cadence, and it is a compromise between two costs a
 * faster poll would multiply: a `ps` capture per TTL window, and a region scan per
 * pane per tick. A state badge that lags a third of a second is not a badge anyone
 * notices lagging; a poll at 10 Hz on a 2,000-process host is.
 */
export const DETECT_INTERVAL_MS = 750

export const SESSION_FILE_NAME = 'session-v1.json'

/** herdr's `session-history.json`: pane screen history, kept apart from the session file. */
export const HISTORY_FILE_NAME = 'session-history.json'

/** Capturing every pane's scrollback is not free: at most this often, and at shutdown. */
export const HISTORY_MIN_INTERVAL_MS = 5_000

export interface RuntimeOptions {
  readonly sessions: SessionManager
  /** Where the session file lives. Absent means nothing is persisted. */
  readonly sessionPath?: string
  /** Default cwd for the first workspace. */
  readonly defaultCwd?: string
  /** Program new panes run. Absent means the login shell, which `SessionManager` picks. */
  readonly shell?: string
  /** Lines of scrollback each pane keeps. */
  readonly scrollback?: number
  /**
   * herdr's `terminal.shell_mode`: whether a pane's shell starts as a login shell
   * (`-l`). `auto` is login on macOS only, as herdr's. Absent means `non_login`, so a
   * runtime built by a test spawns exactly what it names.
   */
  readonly shellMode?: 'auto' | 'login' | 'non_login'
  /**
   * herdr's `server.headless_cols` / `headless_rows`: the size a pane starts at before
   * any client has sized it. Absent means 80x24.
   */
  readonly initialSize?: { readonly cols: number; readonly rows: number }
  /** Called after every accepted mutation, with the new revision. */
  onChange?(revision: number): void
  /** Injected in tests so persistence can be observed without a timer. */
  readonly persistDebounceMs?: number
  /**
   * The endpoint panes report back to, exported into every pane's environment.
   *
   * Absent means hooks are disabled: an integration with nowhere to send a report
   * exits without sending one, which is the correct behaviour for a pane spawned by a
   * test and for any future runtime that has no socket.
   */
  readonly socketPath?: string
  /** herdr's socket (`herdr-api/server.ts`), exported as `HERDR_SOCKET_PATH`. */
  readonly herdrSocketPath?: string
  /** The `herdr-compat` shim, exported as `HERDR_BIN_PATH`. */
  readonly herdrBinPath?: string
  /** Injected in tests. Absent means a real one over a real `ps`. */
  readonly detector?: AgentDetector
  /** 0 disables the poll entirely, which is what most tests want. */
  readonly detectIntervalMs?: number
  /** The config file a theme choice is written back to. Absent means none is. */
  readonly configPath?: string
  readonly claudeMods?: ClaudeMods
  /**
   * herdr's `experimental.pane_history`: save each pane's screen history beside the
   * session file and seed a restored pane's terminal with it. `skip` answers whether a
   * restored pane's agent is about to resume its own conversation there, in which case
   * herdr replays no history into it.
   */
  readonly paneHistory?: {
    enabled(): boolean
    skip?(paneId: string, cwd: string, document: Readonly<Record<string, unknown>>): boolean
  }
}

export function sessionFilePath(daemonDir: string): string {
  return join(daemonDir, SESSION_FILE_NAME)
}

export class SessionRuntime {
  state: AppState
  private readonly sessions: SessionManager
  private readonly options: RuntimeOptions
  private persistTimer: NodeJS.Timeout | null = null
  private disposed = false
  readonly detector: AgentDetector
  private detectTimer: NodeJS.Timeout | null = null
  private detecting = false
  /** Set by `setConfigPath` when a reload names a file. See there. */
  private configPathOverride: string | null = null
  /** The newest hook report per pane, by pane id. See `noteAgentReport`. */
  private readonly hookReports = new Map<string, HookReport>()
  /** Repairs the last restore had to make, surfaced once so a client can show them. */
  readonly restoreRepairs: readonly string[]
  /** herdr's public numbers (`w1:p3`) for this session, kept in the session file. */
  readonly publicIds: PublicIds

  private constructor(options: RuntimeOptions, state: AppState, repairs: readonly string[], persistedIds?: unknown) {
    this.options = options
    this.sessions = options.sessions
    this.state = state
    this.publicIds = new PublicIds(() => this.state, persistedIds)
    this.restoreRepairs = repairs
    this.settings = {
      shell: options.shell === undefined || options.shell.length === 0 ? undefined : options.shell,
      shellMode: options.shellMode ?? 'non_login',
      scrollback: options.scrollback,
      cols: options.initialSize?.cols ?? INITIAL_PANE_COLS,
      rows: options.initialSize?.rows ?? INITIAL_PANE_ROWS
    }
    this.detector = options.detector ?? new AgentDetector()
    this.startDetectionPoll()
  }

  /**
   * Build the runtime, restoring the previous session when there is one.
   *
   * ## The daemon starts empty
   *
   * With no session file there are no workspaces, no tabs and no panes, and the daemon
   * spawns nothing. A daemon is not a session: `leap-chorus daemon.info` from a script
   * must not leave a shell running, and the first client is the one that knows what its
   * first pane should be — `leap-chorus -- vim` means vim, not a shell it then has to
   * replace. So `workspace.create` from the client is what brings a session into being.
   *
   * ## A restored pane gets a new PTY
   *
   * The daemon owns its PTYs as children, so a daemon that exited took them with it;
   * "restore" means the arrangement comes back with live terminals in it, not that the
   * old processes are still running. Phase 1's survival guarantee is the other half of
   * this — a daemon that does *not* exit keeps every PTY through any number of client
   * restarts.
   */
  static create(options: RuntimeOptions): SessionRuntime {
    const ids = new RandomIds(() => randomBytes(5).toString('hex'))
    const base: AppStateOptions = {
      ids,
      now: () => Date.now(),
      ...(options.defaultCwd === undefined ? {} : { defaultCwd: options.defaultCwd })
    }

    const document = options.sessionPath === undefined ? null : readDocument(options.sessionPath)
    if (document === null) return new SessionRuntime(options, new AppState(base), [])

    const restored = restoreState(document, base, { bootstrapWhenEmpty: false })
    const persistedIds = typeof document === 'object' && document !== null ? (document as Record<string, unknown>)['herdrIds'] : undefined
    const runtime = new SessionRuntime(options, restored.state, restored.repairs, persistedIds)
    if (typeof document === 'object' && document !== null) runtime.restoredDocument = document as Record<string, unknown>
    const history = runtime.readHistory()
    for (const pane of restored.panes) {
      const record = restored.state.panes.get(pane.paneId)
      if (!record) continue
      runtime.spawnFor(record)
      runtime.seedHistory(record, history[record.id])
    }
    runtime.schedulePersist()
    return runtime
  }

  // -------------------------------------------------------------------------
  // Dispatch
  // -------------------------------------------------------------------------

  /**
   * Apply an action and carry out whatever it implies.
   *
   * Effects run *after* the state has changed, in the order the reducer produced them,
   * so a kill never races the removal that caused it. A spawn failure is reported on
   * the pane rather than unwinding the action: the pane exists, its shell did not
   * start, and that is a state the user can see and close.
   */
  dispatch(action: Action): ActionResult {
    const result = applyAction(this.state, action)
    if (result.effects.length > 0) this.runEffects(result.effects)
    if (result.changed) {
      this.schedulePersist()
      this.options.onChange?.(this.state.revision)
    }
    if (this.overlays.size > 0) this.restoreOverlays()
    return result
  }

  /**
   * herdr's `overlay_panes`: a pane opened over the focused one (a `pane` custom
   * command, a plugin's `overlay` placement), with the focus and zoom it displaced.
   */
  private readonly overlays = new Map<string, { focus: string | null; zoomed: boolean }>()

  /** Remember what an overlay pane displaced; restored when the pane goes. */
  noteOverlay(paneId: string, previous: { focus: string | null; zoomed: boolean }): void {
    if (this.state.panes.has(paneId)) this.overlays.set(paneId, previous)
  }

  /** herdr's overlay close: the previous pane is focused again, zoomed as it was. */
  private restoreOverlays(): void {
    for (const [paneId, previous] of [...this.overlays]) {
      if (this.state.panes.has(paneId)) continue
      this.overlays.delete(paneId)
      if (previous.focus === null || !this.state.panes.has(previous.focus)) continue
      this.dispatch({ type: 'pane.focus', paneId: previous.focus })
      this.dispatch({ type: 'pane.zoom', paneId: previous.focus, mode: previous.zoomed ? 'on' : 'off' })
    }
  }

  private runEffects(effects: readonly Effect[]): void {
    for (const effect of effects) {
      if (effect.type === 'kill') {
        if (effect.sessionId !== null) this.sessions.remove(effect.sessionId)
        continue
      }
      const pane = this.state.panes.get(effect.paneId)
      if (pane) this.spawnFor(pane)
    }
  }

  /**
   * The spawn settings a config reload may change (`server.reload_config`): they apply
   * to panes spawned from now on, as herdr's do. Running panes are left alone.
   */
  private settings: {
    shell: string | undefined
    shellMode: 'auto' | 'login' | 'non_login'
    scrollback: number | undefined
    cols: number
    rows: number
  } = { shell: undefined, shellMode: 'non_login', scrollback: undefined, cols: INITIAL_PANE_COLS, rows: INITIAL_PANE_ROWS }

  /** Apply reloaded spawn settings; see `settings`. */
  applySettings(next: {
    readonly shell?: string
    readonly shellMode?: 'auto' | 'login' | 'non_login'
    readonly scrollback?: number
    readonly initialSize?: { readonly cols: number; readonly rows: number }
    /** Resolved `terminal.new_cwd`, or null for follow. */
    readonly newCwd?: string | null
  }): void {
    if ('shell' in next) this.settings.shell = next.shell === undefined || next.shell.length === 0 ? undefined : next.shell
    if (next.shellMode !== undefined) this.settings.shellMode = next.shellMode
    if ('scrollback' in next) this.settings.scrollback = next.scrollback
    if (next.initialSize !== undefined) {
      this.settings.cols = next.initialSize.cols
      this.settings.rows = next.initialSize.rows
    }
    if (next.newCwd !== undefined) this.state.newCwd = next.newCwd
  }

  /** The size a pane gets before a client sizes it (`server.headless_*`). */
  get initialPaneSize(): { cols: number; rows: number } {
    return { cols: this.settings.cols, rows: this.settings.rows }
  }

  /** Give a pane a PTY and bind it. Never throws: a pane with no shell is still a pane. */
  private spawnFor(pane: Pane): void {
    if (this.disposed) return
    const shell = this.settings.shell
    const mode = this.settings.shellMode
    // herdr starts its own shell as a login shell when asked (`auto`: on macOS); a pane
    // given a command or arguments runs exactly those.
    const login = pane.command === null && pane.args.length === 0 && (mode === 'login' || (mode === 'auto' && process.platform === 'darwin'))
    try {
      const session = this.sessions.create({
        cols: this.settings.cols,
        rows: this.settings.rows,
        cwd: pane.cwd,
        ...(pane.command === null
          ? shell === undefined
            ? {}
            : { command: shell }
          : { command: pane.command }),
        ...(pane.args.length === 0 ? (login ? { args: ['-l'] } : {}) : { args: pane.args }),
        env: this.options.claudeMods?.environment(
          this.state.workspaceOfPane(pane.id)?.claudeMods === true,
          pane.cwd,
          { ...this.paneEnv(pane), ...pane.env, ...this.herdrEnv(pane) }
        ) ?? { ...this.paneEnv(pane), ...pane.env, ...this.herdrEnv(pane) },
        ...(this.settings.scrollback === undefined ? {} : { scrollback: this.settings.scrollback })
      })
      // Bound directly rather than through `dispatch`, because this runs *inside* an
      // action's effects and re-entering the reducer there would interleave revisions.
      pane.sessionId = session.id
      pane.exited = false
    } catch {
      pane.sessionId = null
      pane.exited = true
    }
  }

  /**
   * What every pane learns about the multiplexer it is running inside.
   *
   * Three variables, and the pane's own `env` overrides all of them — an explicitly
   * requested environment is the caller's, not ours to shadow.
   *
   * `LEAP_CHORUS_PANE_ID` is the address a hook reports to, and it is why a hook needs
   * no discovery: the agent's process tree inherits the id of the pane it is in.
   * `LEAP_CHORUS` is the flag a shell profile or an agent config can test without
   * having to know about either of the others.
   */
  private paneEnv(pane: Pane): Record<string, string> {
    return {
      LEAP_CHORUS: '1',
      LEAP_CHORUS_PANE_ID: pane.id,
      ...(this.options.socketPath === undefined ? {} : { LEAP_CHORUS_SOCKET_PATH: this.options.socketPath })
    }
  }

  /**
   * herdr's identity variables, so herdr's CLI, agent skill and tools written for herdr
   * work from inside a pane (`src/app/ids.rs` `pane_launch_env`, socket-api doc).
   *
   * Applied after the pane's own `env`, the reverse of `paneEnv`: herdr documents its
   * managed variables as authoritative over caller-provided env, and a pane that
   * claimed another pane's `HERDR_PANE_ID` would misroute every report it sends.
   * Ids are herdr's public forms (`w1`, `w1:t1`, `w1:p3`; `herdr-api/ids.ts`), fixed
   * at spawn as herdr's are: a pane moved to another workspace keeps the old ones,
   * which go on resolving to it.
   */
  private herdrEnv(pane: Pane): Record<string, string> {
    if (this.options.herdrSocketPath === undefined) return {}
    const tab = this.state.tabOfPane(pane.id) ?? undefined
    const workspaceId = tab?.workspaceId
    return {
      HERDR_ENV: '1',
      HERDR_SOCKET_PATH: this.options.herdrSocketPath,
      ...(this.options.herdrBinPath === undefined ? {} : { HERDR_BIN_PATH: this.options.herdrBinPath }),
      ...(workspaceId === undefined ? {} : { HERDR_WORKSPACE_ID: this.publicIds.workspace(workspaceId) }),
      ...(workspaceId === undefined || tab === undefined ? {} : { HERDR_TAB_ID: this.publicIds.tab(workspaceId, tab.id) }),
      ...(workspaceId === undefined ? {} : { HERDR_PANE_ID: this.publicIds.pane(workspaceId, pane.id) })
    }
  }

  claudeModsStatus(workspaceId: string): ClaudeModsStatus {
    const workspace = this.state.workspaces.get(workspaceId)
    if (workspace === undefined) throw new Error('Unknown workspace')
    return this.options.claudeMods?.status(workspaceId, workspace.claudeMods, workspace.cwd) ?? {
      workspaceId, enabled: workspace.claudeMods, health: workspace.claudeMods ? 'unavailable' : 'disabled',
      detail: 'Claude mod storage is unavailable.', claudeVersion: null, mods: CLAUDE_MODS
    }
  }

  setClaudeMods(workspaceId: string, enabled: boolean): ClaudeModsStatus {
    const workspace = this.state.workspaces.get(workspaceId)
    if (workspace === undefined) throw new Error('Unknown workspace')
    if (workspace.claudeMods !== enabled) {
      workspace.claudeMods = enabled
      this.state.revision += 1
      this.schedulePersist()
      this.options.onChange?.(this.state.revision)
    }
    return this.claudeModsStatus(workspaceId)
  }

  /**
   * A runtime session ended: close its pane.
   *
   * A pane whose program exited is gone, the way a tmux pane is — and closing it here
   * rather than in a client is what makes it gone for *every* client, and what finally
   * disposes the session. A pane that never got a program (a spawn that failed) is the
   * other case and is left in place, marked exited, for the user to see and close.
   */
  noteSessionExit(sessionId: string): void {
    // herdr: the popup closes when its process exits.
    if (this.popup !== null && this.popup.sessionId === sessionId) {
      this.popup = null
      this.popupChanged()
      return
    }
    const pane = this.state.paneBySessionId(sessionId)
    if (!pane) return
    this.dispatch({ type: 'runtime.pane_exited', paneId: pane.id })
    this.dispatch({ type: 'pane.close', paneId: pane.id })
  }

  /** A program set its terminal title. */
  noteSessionTitle(sessionId: string, title: string): void {
    const pane = this.state.paneBySessionId(sessionId)
    if (!pane) return
    this.dispatch({ type: 'runtime.pane_title', paneId: pane.id, title })
  }

  paneForSession(sessionId: string): Pane | null {
    return this.state.paneBySessionId(sessionId)
  }

  // -------------------------------------------------------------------------
  // Agent detection
  // -------------------------------------------------------------------------

  /**
   * A report from an agent's own integration.
   *
   * Returns false when the report is dropped, which happens for two reasons. An
   * unknown pane is a hook that outlived the pane it was installed for. A `seq` at or
   * below the one already held is an out-of-order delivery — hook processes are
   * separate and short lived, so a slow `working` can land after the `idle` that
   * followed it, and applying it would leave the pane wrong until the next screen poll
   * disagreed.
   */
  noteAgentReport(report: {
    paneId: string
    agent: string
    state: HookReport['state'] | undefined
    /** Absent means "always newer", as herdr treats a report without `seq`. */
    seq?: number
    agentSessionId?: string
    /** Which integration is speaking. Freshness is per source when one is given. */
    source?: string
  }): boolean {
    const pane = this.state.panes.get(report.paneId)
    if (!pane) return false
    const previous = this.hookReports.get(report.paneId)
    const sameReporter =
      previous !== undefined &&
      (report.source !== undefined && previous.source !== undefined ? previous.source === report.source : previous.agent === report.agent)
    if (sameReporter && report.seq !== undefined && report.seq <= previous.seq) return false

    // A report with no state is a session-identity report: it says which conversation
    // is in this pane without claiming anything about what it is doing.
    if (report.state !== undefined) {
      this.hookReports.set(report.paneId, {
        agent: report.agent,
        state: report.state,
        seq: report.seq ?? (sameReporter ? previous.seq : 0),
        receivedAtMs: Date.now(),
        ...(report.agentSessionId === undefined ? {} : { agentSessionId: report.agentSessionId }),
        ...(report.source === undefined ? {} : { source: report.source })
      })
    }

    this.dispatch({
      type: 'runtime.pane_agent',
      paneId: report.paneId,
      agent: report.agent,
      status: report.state ?? pane.agentStatus ?? 'unknown',
      ...(report.agentSessionId === undefined ? {} : { agentSessionId: report.agentSessionId })
    })
    return true
  }

  /** The hook report a pane holds now, if any: which integration has authority. */
  hookReportFor(paneId: string): HookReport | null {
    return this.hookReports.get(paneId) ?? null
  }

  /**
   * End an integration's authority over a pane (herdr's `pane.release_agent` and
   * `pane.clear_agent_authority`). Only the reporter that holds it can release it; a
   * source of undefined clears whoever holds it. Detection takes over on the next
   * poll, which runs now rather than on the timer.
   */
  releaseAgentReport(paneId: string, match: { source?: string; agent?: string; seq?: number }): boolean {
    const held = this.hookReports.get(paneId)
    if (held === undefined) return false
    if (match.source !== undefined && held.source !== undefined && held.source !== match.source) return false
    if (match.agent !== undefined && held.agent !== match.agent) return false
    if (match.seq !== undefined && match.seq < held.seq) return false
    this.hookReports.delete(paneId)
    void this.detectOnce().catch(() => {
      // The next poll retries.
    })
    return true
  }

  /**
   * The pane's shell pid and its recorded cwd, or null when it has no live session.
   *
   * Both, because the live lookup can fail — a process that just exited — and the
   * recorded directory is the right thing to fall back to.
   */
  paneCwdInput(paneId: string): { shellPid: number | null; recorded: string } | null {
    const pane = this.state.panes.get(paneId)
    if (!pane) return null
    const session = pane.sessionId === null ? null : this.sessions.get(pane.sessionId)
    return { shellPid: session?.pid ?? null, recorded: pane.cwd }
  }

  /** What the detector needs to know about one pane, or null if it has no session. */
  detectionInputFor(paneId: string): PaneDetectionInput | null {
    const pane = this.state.panes.get(paneId)
    if (!pane || pane.sessionId === null) return null
    const session = this.sessions.get(pane.sessionId)
    if (!session || session.pid === null) return null
    return {
      shellPid: session.pid,
      screen: session.detectionScreen(),
      oscTitle: session.oscTitle,
      oscProgress: session.oscProgress,
      hook: this.hookReports.get(paneId) ?? null,
      previousAgent: pane.agent,
      previousStatus: pane.agentStatus
    }
  }

  /**
   * Classify every pane, off one process-table capture.
   *
   * Public because the poll is a timer and a test should not have to wait for one.
   * Returns how many panes changed, which is also what makes it assertable.
   */
  async detectOnce(): Promise<number> {
    if (this.disposed) return 0
    const inputs = new Map<string, PaneDetectionInput>()
    for (const paneId of this.state.panes.keys()) {
      const input = this.detectionInputFor(paneId)
      if (input !== null) inputs.set(paneId, input)
    }
    if (inputs.size === 0) return 0

    const results = await this.detector.detectAll(inputs)
    if (this.disposed) return 0

    let changed = 0
    for (const [paneId, result] of results) {
      // `runtime.pane_agent` is a no-op when the verdict is unchanged, so the common
      // case — nothing happened this tick — costs no revision and no broadcast.
      const outcome = this.dispatch({ type: 'runtime.pane_agent', paneId, agent: result.agent, status: result.status })
      if (outcome.changed) changed += 1
    }
    return changed
  }

  private startDetectionPoll(): void {
    const interval = this.options.detectIntervalMs ?? DETECT_INTERVAL_MS
    if (interval <= 0) return
    const timer = setInterval(() => {
      // One poll at a time: a slow `ps` on a loaded host must not stack ticks.
      if (this.detecting) return
      this.detecting = true
      void this.detectOnce()
        .catch(() => {
          // A failed poll is the next poll's problem. Panes keep what they had.
        })
        .finally(() => {
          this.detecting = false
        })
    }, interval)
    // Never hold the event loop open just to poll for agent state.
    timer.unref()
    this.detectTimer = timer
  }

  // -------------------------------------------------------------------------
  // Wire projection
  // -------------------------------------------------------------------------

  /** herdr's popup pane: one at a time, not in any layout. See `PopupRecord`. */
  private popup: PopupRecord | null = null

  /** The pane area the last attached client reported (`client.viewport`), in cells. */
  private clientArea: { cols: number; rows: number } | null = null

  noteClientArea(cols: number, rows: number): void {
    this.clientArea = { cols, rows }
  }

  /**
   * Open the popup: a terminal session that belongs to no tab. herdr refuses a second
   * while one is open ("popup already open"). The client sizes it to its box.
   */
  openPopup(options: {
    command: string
    args?: readonly string[]
    cwd?: string
    env?: Readonly<Record<string, string>>
    title?: string | null
    width?: number | string | null
    height?: number | string | null
  }): PopupRecord {
    if (this.disposed) throw new Error('runtime disposed')
    if (this.popup !== null) throw new Error('popup already open')
    const focused = this.state.focusedPaneId === null ? undefined : this.state.panes.get(this.state.focusedPaneId)
    // Start at the size the client will draw it at when one has said how large its pane
    // area is: a program that reads the size once at startup would miss a later resize.
    const box = this.clientArea === null
      ? null
      : popupBox({ width: options.width ?? null, height: options.height ?? null }, { x: 0, y: 0, width: this.clientArea.cols, height: this.clientArea.rows })
    const session = this.sessions.create({
      cols: Math.max(1, box?.inner.width ?? this.settings.cols),
      rows: Math.max(1, box?.inner.height ?? this.settings.rows),
      cwd: options.cwd ?? focused?.cwd ?? process.cwd(),
      command: options.command,
      ...(options.args === undefined || options.args.length === 0 ? {} : { args: [...options.args] }),
      env: { ...(focused === undefined ? {} : this.paneEnv(focused)), ...(options.env ?? {}) }
    })
    this.popup = {
      sessionId: session.id,
      title: options.title !== undefined && options.title !== null && options.title.length > 0 ? options.title : 'popup',
      width: options.width ?? null,
      height: options.height ?? null
    }
    this.popupChanged()
    return this.popup
  }

  /** Close the popup and end its process. False when none was open (herdr's `popup_not_open`). */
  closePopup(): boolean {
    const popup = this.popup
    if (popup === null) return false
    this.popup = null
    this.sessions.remove(popup.sessionId)
    this.popupChanged()
    return true
  }

  private popupChanged(): void {
    this.state.revision += 1
    this.options.onChange?.(this.state.revision)
  }

  snapshot(): SessionStateSnapshot {
    const workspaces: WorkspaceRecord[] = []
    const tabs: TabRecord[] = []
    const panes: PaneRecord[] = []

    for (const workspace of this.state.orderedWorkspaces()) {
      workspaces.push({
        workspaceId: workspace.id,
        number: workspace.number,
        label: workspace.label,
        cwd: workspace.cwd,
        tabIds: [...workspace.tabIds],
        activeTabId: workspace.activeTabId
      })
      for (const tab of this.state.tabsOf(workspace.id)) {
        tabs.push({
          tabId: tab.id,
          workspaceId: tab.workspaceId,
          number: tab.number,
          label: tab.label,
          layout: wireLayout(tab.layout),
          focusedPaneId: tab.focusedPaneId,
          zoomed: tab.zoomed
        })
        for (const paneId of paneIds(tab.layout)) {
          const pane = this.state.panes.get(paneId)
          if (!pane) continue
          panes.push({
            paneId: pane.id,
            sessionId: pane.sessionId,
            number: pane.number,
            label: pane.label,
            title: pane.title,
            cwd: pane.cwd,
            exited: pane.exited,
            rightClick: pane.rightClick,
            scrollOffset: pane.scrollOffset,
            agent: pane.agent,
            agentStatus: pane.agentStatus
          })
        }
      }
    }

    return {
      revision: this.state.revision,
      workspaces,
      workspaceOrder: [...this.state.workspaceOrder],
      tabs,
      panes,
      activeWorkspaceId: this.state.activeWorkspaceId,
      focusedPaneId: this.state.focusedPaneId,
      popup: this.popup
    }
  }

  /**
   * Write `[theme] name` into the user's config file.
   *
   * See `configSetTheme` for why this edits bytes rather than reserializing. The path
   * is the one the loader found; when it found none, the default location is created,
   * because "apply this theme" has to survive a restart to mean anything.
   */
  /**
   * Point later writes at a different config file.
   *
   * `--config` reaches the daemon as a `server.reload_config` *after* it has started,
   * so the path it was constructed with is the search default and not the file the
   * user actually asked for. Without this, applying a theme wrote to the wrong place —
   * or to nowhere — while the client read from the right one.
   */
  setConfigPath(path: string | null): void {
    this.configPathOverride = path
  }

  writeThemeName(theme: string): { path: string | null; theme: string; config: unknown } {
    const path = this.writeConfigValue('theme', 'name', `"${theme}"`)
    return { path, theme, config: null }
  }

  /** Write one `key = value` into one `[section]`. See `writeThemeName`'s note. */
  writeSetting(section: string, key: string, literal: string): string | null {
    return this.writeConfigValue(section, key, literal)
  }

  /** Remove one `key = …` line from one `[section]`; the file is otherwise untouched. */
  removeSetting(section: string, key: string): string | null {
    const path = this.configPathOverride ?? this.options.configPath ?? null
    if (path === null) return null
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch {
      return path
    }
    const start = new RegExp(`^\\s*\\[${section}\\][^\\n]*\\n`, 'mu').exec(text)
    if (start === null) return path
    const head = text.slice(0, start.index + start[0].length)
    const body = text.slice(head.length)
    const next = /^\s*\[/mu.exec(body)
    const inner = next === null ? body : body.slice(0, next.index)
    const tail = next === null ? '' : body.slice(next.index)
    const updated = inner.replace(new RegExp(`^\\s*${key}\\s*=[^\\n]*(?:\\n|$)`, 'mu'), '')
    if (updated === inner) return path
    try {
      writeFileDurable(path, head + updated + tail, { backup: true })
    } catch {
      return null
    }
    return path
  }

  private writeConfigValue(section: string, key: string, literal: string): string | null {
    const path = this.configPathOverride ?? this.options.configPath ?? null
    if (path === null) return null

    let text = ''
    try {
      text = readFileSync(path, 'utf8')
    } catch {
      // No file yet: the first setting written creates one.
    }

    const line = `${key} = ${literal}`
    const keyPattern = new RegExp(`^\\s*${key}\\s*=`, 'mu')
    const headPattern = new RegExp(`^\\s*\\[${section}\\]`, 'mu')
    if (keyPattern.test(sectionText(text, section))) {
      text = replaceInSection(text, section, key, line)
    } else if (headPattern.test(text)) {
      text = text.replace(new RegExp(`^(\\s*\\[${section}\\][^\\n]*\\n)`, 'mu'), `$1${line}\n`)
    } else {
      text = `${text.length === 0 || text.endsWith('\n') ? text : `${text}\n`}\n[${section}]\n${line}\n`
    }

    try {
      // Durable, and with a `.bak`. This file is the user's own — they typed most of it
      // — and until this phase it was rewritten in place, so a kill between the
      // truncate and the write left them with an empty config and every setting back at
      // its default. See `durable.ts`.
      writeFileDurable(path, text, { backup: true })
    } catch {
      return null
    }
    return path
  }

  // -------------------------------------------------------------------------
  // Persistence
  // -------------------------------------------------------------------------

  /** Sections other subsystems keep in the session file, by name. See `persistedSection`. */
  private readonly sections = new Map<string, () => unknown>()
  /** The document this session was restored from, for those subsystems to read once. */
  private restoredDocument: Record<string, unknown> = {}

  /**
   * Keep a named section in the session file, beside the model: herdr saves agent names,
   * sessions and worktree membership in its snapshot, and those live outside `core`
   * (`herdr-api/agents.ts`). `serialize` is called at every write. Returns what the
   * restored file held under that name, or undefined.
   */
  persistedSection(name: string, serialize: () => unknown): unknown {
    this.sections.set(name, serialize)
    return this.restoredDocument[name]
  }

  /** Something a persisted section holds changed: write the session file soon. */
  requestPersist(): void {
    this.schedulePersist()
  }

  private schedulePersist(): void {
    if (this.options.sessionPath === undefined || this.disposed) return
    if (this.persistTimer !== null) return
    const delay = this.options.persistDebounceMs ?? PERSIST_DEBOUNCE_MS
    if (delay <= 0) {
      this.persistNow()
      return
    }
    const timer = setTimeout(() => {
      this.persistTimer = null
      this.persistNow()
    }, delay)
    // Never hold the event loop open just to write a session file.
    timer.unref()
    this.persistTimer = timer
  }

  // ---- pane history (herdr's `experimental.pane_history`) -----------------------------

  private get historyPath(): string | null {
    return this.options.sessionPath === undefined ? null : join(dirname(this.options.sessionPath), HISTORY_FILE_NAME)
  }
  private lastHistoryAt = 0

  /** The saved history per pane id, or nothing when the key is off or the file is unusable. */
  private readHistory(): Record<string, { ansi: string }> {
    const path = this.historyPath
    if (path === null || this.options.paneHistory?.enabled() !== true) return {}
    const document = readDocument(path) as { panes?: unknown } | null
    if (document === null || typeof document.panes !== 'object' || document.panes === null) return {}
    const out: Record<string, { ansi: string }> = {}
    for (const [paneId, saved] of Object.entries(document.panes as Record<string, unknown>)) {
      const ansi = (saved as { ansi?: unknown } | null)?.ansi
      if (typeof ansi === 'string' && ansi.length > 0) out[paneId] = { ansi }
    }
    return out
  }

  /**
   * Put a restored pane's saved screen back before its new shell prints anything
   * (herdr's `spawn_with_initial_history`). Not where the pane's agent is about to
   * resume: its own resume brings the conversation back.
   */
  private seedHistory(pane: Pane, saved: { ansi: string } | undefined): void {
    if (saved === undefined || pane.sessionId === null) return
    if (this.options.paneHistory?.skip?.(pane.id, pane.cwd, this.restoredDocument) === true) return
    void this.sessions.get(pane.sessionId)?.emulator.writeText(`${saved.ansi.replace(/\n/gu, '\r\n')}\x1b[0m\r\n`)
  }

  /** Write `session-history.json`, or remove it once the key is off. */
  private persistHistory(force: boolean): void {
    const path = this.historyPath
    if (path === null) return
    if (this.options.paneHistory?.enabled() !== true) {
      // herdr drops the saved history when the key is turned off.
      if (this.lastHistoryAt !== -1 && existsSync(path)) rmSync(path, { force: true })
      this.lastHistoryAt = -1
      return
    }
    const now = Date.now()
    if (!force && this.lastHistoryAt > 0 && now - this.lastHistoryAt < HISTORY_MIN_INTERVAL_MS) return
    this.lastHistoryAt = now
    const panes: Record<string, { ansi: string; lines: number }> = {}
    for (const pane of this.state.panes.values()) {
      const lines = pane.sessionId === null ? undefined : this.sessions.get(pane.sessionId)?.emulator.ansiLines('normal')
      if (lines !== undefined && lines.length > 0) panes[pane.id] = { ansi: lines.join('\n'), lines: lines.length }
    }
    // Screen history can hold anything a terminal showed: private, like the session file.
    writeFileDurable(path, `${JSON.stringify({ version: 1, panes })}\n`, { mode: 0o600, dirMode: 0o700 })
  }

  /** Write the session file immediately. Used on shutdown and by tests. */
  persistNow(force = false): void {
    const path = this.options.sessionPath
    if (path === undefined) return
    try {
      // herdr keeps its public numbers in the snapshot; ours ride beside the model's.
      const sections: Record<string, unknown> = {}
      for (const [name, serialize] of this.sections) sections[name] = serialize()
      const body = `${JSON.stringify({ ...serializeState(this.state), herdrIds: this.publicIds.serialize(), ...sections }, null, 2)}\n`
      // Sibling, fsync, rename, fsync the directory. The first three were already here;
      // the fsyncs are what stop a power loss from publishing an empty inode where the
      // session file was — atomic for readers is not the same as durable. See
      // `durable.ts`. No `.bak`: this file is rewritten every few seconds.
      writeFileDurable(path, body, { mode: 0o600, dirMode: 0o700 })
    } catch {
      // Losing the session file costs the next restore, not this session.
    }
    try {
      this.persistHistory(force)
    } catch {
      // History is a convenience; the session file above is what a restore needs.
    }
  }

  dispose(): void {
    if (this.disposed) return
    if (this.detectTimer !== null) {
      clearInterval(this.detectTimer)
      this.detectTimer = null
    }
    this.hookReports.clear()
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    this.persistNow(true)
    this.disposed = true
  }
}

function wireLayout(node: LayoutNode): WireLayoutNode {
  if (node.kind === 'pane') return { type: 'pane', paneId: node.id }
  return {
    type: 'split',
    direction: node.direction,
    ratio: node.ratio,
    first: wireLayout(node.first),
    second: wireLayout(node.second)
  }
}

function readDocument(path: string): unknown | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown
  } catch {
    return null
  }
}

/** The text of one `[section]`, or '' when there is none. */
function sectionText(text: string, section: string): string {
  const start = new RegExp(`^\\s*\\[${section}\\][^\\n]*\\n`, 'mu').exec(text)
  if (start === null) return ''
  const rest = text.slice(start.index + start[0].length)
  const next = /^\s*\[/mu.exec(rest)
  return next === null ? rest : rest.slice(0, next.index)
}

/** Replace one `key =` line inside one section, leaving every other byte alone. */
function replaceInSection(text: string, section: string, key: string, line: string): string {
  const start = new RegExp(`^\\s*\\[${section}\\][^\\n]*\\n`, 'mu').exec(text)
  if (start === null) return text
  const head = text.slice(0, start.index + start[0].length)
  const body = text.slice(head.length)
  const next = /^\s*\[/mu.exec(body)
  const inner = next === null ? body : body.slice(0, next.index)
  const tail = next === null ? '' : body.slice(next.index)
  return head + inner.replace(new RegExp(`^\\s*${key}\\s*=[^\\n]*$`, 'mu'), line) + tail
}
