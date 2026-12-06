/**
 * Drive the real TUI inside a real PTY, and read back what it drew.
 *
 * PHASE-2's criterion 2 is "a visible, working multiplexer ... rendered correctly in a
 * real terminal". A human in iTerm2 is the final word on that and is recorded in
 * HANDOFF.md, but a human is not a regression test. This harness is the mechanical half:
 *
 *   node dist/main.js  ->  node-pty  ->  @xterm/headless  ->  assertions
 *
 * The client believes it is attached to a terminal, because it is: node-pty gives it a
 * TTY with a real winsize, so `isTTY`, raw mode, and SIGWINCH all behave. Its output is
 * parsed by the same emulator the daemon uses, so what the assertions see is what a
 * terminal would have shown — including the alternate screen and the cursor position.
 *
 * Two things this cannot prove, and which the handoff states plainly instead: that a
 * specific terminal's font renders a box-drawing character the way we expect, and that
 * synchronized output actually suppresses tearing.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pty from 'node-pty'
import { PaneEmulator, resolveDaemonPaths, snapshotToText, spawnDetachedDaemon, probeDaemon, isProcessAlive, type DaemonPaths } from '@leap-chorus/daemon'

const here = dirname(fileURLToPath(import.meta.url))
/** The tests run the *built* client, because what they exercise is a real process. */
export const CLIENT_ENTRY = join(here, '..', 'dist', 'main.js')

export async function waitUntil(
  check: () => boolean | Promise<boolean>,
  describeFailure: () => string,
  timeoutMs = 15_000,
  intervalMs = 20
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let last = false
  while (Date.now() < deadline) {
    last = await check()
    if (last) return
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`Timed out: ${describeFailure()}`)
}

export interface HarnessOptions {
  readonly cols?: number
  readonly rows?: number
  readonly command?: string
  readonly args?: readonly string[]
  /** Working directory for the first pane, passed through as `--cwd`. */
  readonly cwd?: string
  /**
   * Extra environment for the pane's process. It goes to the *daemon*, because that is
   * what spawns the pty; the client only names the command.
   */
  readonly env?: Readonly<Record<string, string>>
  /**
   * Answer the client's DECRQM probe for mode 2026 with this value, as a terminal that
   * implements the mode would. Leave undefined to stay silent, like one that does not.
   */
  readonly answerDecrqm?: number
  /**
   * Config TOML for this run, written to the temp root and pointed at by `$LEAP_CHORUS_CONFIG`.
   *
   * It goes to the *daemon*, which owns the file, and reaches the client through
   * `config.get`. Absent means the shipped defaults, sidebar and tab bar included.
   */
  readonly config?: string
}

/**
 * A config with no sidebar and no tab bar.
 *
 * Tests that assert on pane geometry — which column a border is in, where a click
 * lands — want the panes to own the whole screen. `chrome.test.ts` covers the default
 * layout, so turning the furniture off here narrows a test rather than avoiding one.
 */
/**
 * No sidebar, no tab bar, and square pane corners.
 *
 * The first two are so a test can assert on which column a border is in. The third is
 * pinned for the same reason the benchmark pins `sidebar-width`: these tests are about
 * pane *geometry*, and `[ui] pane-borders` is a look. The default is `round`, which
 * `chrome.test.ts` is the one that exercises.
 */
export const PLAIN_UI_CONFIG = '[ui]\nsidebar = false\ntab-bar = false\npane-borders = "plain"\n'

/**
 * Add `preset = "tmux"` to a config's `[keys]` table, creating the table if it has none,
 * and `pane_scrollbars = false` to `[ui]`: herdr's scrollbar gutter takes a pane's last
 * column, and these tests measure pane geometry without it.
 */
export function withTmuxPreset(source: string): string {
  return withTmuxKeys(withoutScrollbars(source))
}

function withoutScrollbars(source: string): string {
  if (/^\s*pane_scrollbars\s*=/mu.test(source)) return source
  if (/^\[ui\]\s*$/mu.test(source)) return source.replace(/^\[ui\]\s*$/mu, '[ui]\npane_scrollbars = false')
  return `${source}\n[ui]\npane_scrollbars = false\n`
}

function withTmuxKeys(source: string): string {
  if (/^\s*preset\s*=/mu.test(source)) return source
  if (/^\[keys\]\s*$/mu.test(source)) return source.replace(/^\[keys\]\s*$/mu, '[keys]\npreset = "tmux"')
  return `${source}\n[keys]\npreset = "tmux"\n`
}

export class TuiHarness {
  /** Everything the client has written to its terminal, unparsed. */
  raw = ''
  private readonly emulator: PaneEmulator
  private exited = false
  private exitCode: number | null = null

  private constructor(
    private readonly term: pty.IPty,
    private readonly dataRoot: string,
    readonly paths: DaemonPaths,
    private readonly daemonPid: number,
    emulator: PaneEmulator,
    private cols: number,
    private rows: number
  ) {
    this.emulator = emulator
  }

  static async start(options: HarnessOptions = {}): Promise<TuiHarness> {
    const cols = options.cols ?? 100
    const rows = options.rows ?? 30
    // Short prefix: the endpoint path has a sun_path budget (see daemon/src/paths.ts).
    const dataRoot = mkdtempSync(join(tmpdir(), 'hrt-'))
    const paths = resolveDaemonPaths({ dataRoot })
    // Every harness runs `keys.preset = "tmux"`: these tests drive the bindings herdr-ts
    // shipped before phase 16 made herdr's keymap the default. The file is always
    // written so the user's own config is never what a test reads.
    const configPath = join(dataRoot, 'config.toml')
    writeFileSync(configPath, withTmuxPreset(options.config ?? ''))
    const configEnv: Record<string, string> = { LEAP_CHORUS_CONFIG: configPath }
    const daemonPid = spawnDetachedDaemon({
      paths,
      env: { ...process.env, ...configEnv, ...(options.env ?? {}) }
    })
    await waitUntil(async () => (await probeDaemon(paths)) !== null, () => `daemon never bound ${paths.socketPath}`)

    const args = [CLIENT_ENTRY, '--data-root', dataRoot]
    if (options.cwd !== undefined) args.push('--cwd', options.cwd)
    if (options.command !== undefined) args.push('--', options.command, ...(options.args ?? []))

    const term = pty.spawn(process.execPath, args, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd: dataRoot,
      env: {
        ...process.env,
        ...configEnv,
        TERM: 'xterm-256color',
        LEAP_CHORUS_DATA_DIR: dataRoot,
        PS1: '$ '
      } as Record<string, string>
    })

    const emulator = new PaneEmulator({ cols, rows, scrollback: 200 })
    const harness = new TuiHarness(term, dataRoot, paths, daemonPid, emulator, cols, rows)
    harness.configPath = options.config === undefined ? null : configPath

    term.onData((chunk) => {
      harness.raw += chunk
      void emulator.write(chunk)
      if (options.answerDecrqm !== undefined && /\x1b\[\?2026\$p/u.test(chunk)) {
        term.write(`\x1b[?2026;${options.answerDecrqm}$y`)
      }
    })
    term.onExit(({ exitCode }) => {
      harness.exited = true
      harness.exitCode = exitCode
    })
    return harness
  }

  get hasExited(): boolean {
    return this.exited
  }

  get lastExitCode(): number | null {
    return this.exitCode
  }

  /** Where this harness's daemon keeps its state, for driving the CLI against it. */
  get root(): string {
    return this.dataRoot
  }

  /**
   * The config file this harness wrote, or null when it was started without one.
   *
   * Public so a test can rewrite it and then ask the client to reload — which is what
   * `C-b R` does, and the only way to check that a setting takes effect *without the
   * panel closing*.
   */
  configPath: string | null = null

  /** Replace the config file's contents. The client only sees it on a reload. */
  rewriteConfig(source: string): void {
    if (this.configPath === null) throw new Error('this harness was started without a config')
    writeFileSync(this.configPath, withTmuxPreset(source))
  }

  get size(): { cols: number; rows: number } {
    return { cols: this.cols, rows: this.rows }
  }

  write(data: string): void {
    if (!this.exited) this.term.write(data)
  }

  /**
   * Type raw bytes at the client, the way a terminal does.
   *
   * node-pty types `write` as taking a string but hands a Buffer straight to the fd (see
   * daemon/src/pty-host.ts), which is the only way to deliver a byte that is not valid
   * UTF-8 — and those are exactly the bytes worth testing.
   */
  writeBytes(bytes: Uint8Array): void {
    if (!this.exited) this.term.write(Buffer.from(bytes) as unknown as string)
  }

  /** Send the Ctrl-B prefix plus one command key. */
  command(key: string): void {
    this.write(`\x02${key}`)
  }

  resize(cols: number, rows: number): void {
    this.cols = cols
    this.rows = rows
    this.term.resize(cols, rows)
    this.emulator.resize(cols, rows)
  }

  /** The screen as the terminal would show it, with every pending byte parsed. */
  async screen(): Promise<string> {
    await this.emulator.write(new Uint8Array(0))
    return snapshotToText(this.emulator.snapshot(0, 'active'))
  }

  async cursor(): Promise<{ x: number; y: number; visible: boolean }> {
    await this.emulator.write(new Uint8Array(0))
    return this.emulator.snapshot(0, 'active').cursor
  }

  async bufferKind(): Promise<'normal' | 'alternate'> {
    await this.emulator.write(new Uint8Array(0))
    return this.emulator.snapshot(0, 'active').buffer
  }

  /** Wait until the rendered screen satisfies a predicate. */
  async waitForScreen(predicate: (screen: string) => boolean, describe: string, timeoutMs = 15_000): Promise<string> {
    let seen = ''
    await waitUntil(
      async () => {
        seen = await this.screen()
        return predicate(seen)
      },
      () => `${describe}\n--- last screen ---\n${seen}\n--- end ---`,
      timeoutMs
    )
    return seen
  }

  waitForText(needle: string, timeoutMs = 15_000): Promise<string> {
    return this.waitForScreen((screen) => screen.includes(needle), `screen never showed ${JSON.stringify(needle)}`, timeoutMs)
  }

  /** Wait for the app's first frame: a bordered pane and the status bar. */
  waitForReady(): Promise<string> {
    return this.waitForScreen(
      // Corner-agnostic: `[ui] pane-borders` chooses between `╭╮╰╯` and `┌┐└┘`, and a
      // harness that waits for one of them cannot start a client configured for the
      // other. The vertical rule is in both sets and in neither status bar.
      (screen) => screen.includes('leap-chorus') && screen.includes('│'),
      'the TUI never drew its first frame'
    )
  }

  async stop(): Promise<void> {
    if (!this.exited) {
      try {
        this.term.kill()
      } catch {
        // Already gone.
      }
    }
    if (isProcessAlive(this.daemonPid)) {
      try {
        process.kill(this.daemonPid, 'SIGTERM')
      } catch {
        // Already gone.
      }
    }
    await waitUntil(() => !isProcessAlive(this.daemonPid), () => `daemon ${this.daemonPid} did not exit`, 5_000).catch(
      () => {
        try {
          process.kill(this.daemonPid, 'SIGKILL')
        } catch {
          // Already gone.
        }
      }
    )
    this.emulator.dispose()
    rmSync(this.dataRoot, { recursive: true, force: true })
  }
}

/**
 * A marker that a shell's echo of the command producing it will not match.
 *
 * Phase 1 hit this: a test waiting for its own marker matched the tty echo of the command
 * line, and passed before the command had run. Splitting the literal means the echoed
 * line reads `echo ma""rker` while only the output reads `marker`.
 */
export function markerCommand(marker: string): string {
  const cut = Math.max(1, Math.floor(marker.length / 2))
  return `echo ${marker.slice(0, cut)}""${marker.slice(cut)}\r`
}
