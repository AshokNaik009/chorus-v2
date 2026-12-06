/**
 * Copy to the system clipboard, the only way a terminal can: OSC 52.
 *
 * PHASE-11 asks for this to be decided rather than defaulted into, because four drawer
 * menus have a `Copy …` entry and this project had no clipboard path at all.
 *
 * ## Why OSC 52 and not `pbcopy` / `xclip` / `wl-copy`
 *
 * The client is the process attached to the terminal, and the terminal may be on a
 * different machine: `leap-chorus` over SSH draws on a laptop and runs on a server,
 * and a `pbcopy` spawned there copies into the *server's* clipboard, which nobody can
 * paste from. OSC 52 is an escape sequence the terminal emulator itself acts on, so it
 * lands on the machine with the keyboard. That is the reason to prefer it, and it is
 * the reason herdr and every other TUI does the same.
 *
 * ## And why the caller has to say it might not have worked
 *
 * There is **no reply**. A terminal that does not implement OSC 52 — or implements it
 * and has clipboard writes disabled, which is the default in xterm and in some
 * configurations of others — silently discards the sequence. There is nothing to wait
 * for and nothing to check. So `copyToClipboard` returns the sentence the caller must
 * show: it names what was copied *and* says it may have been ignored. A copy that
 * cannot be confirmed must say so rather than appear to work; the alternative PHASE-11
 * offers is dropping the `Copy` entries, and a menu entry that silently does nothing
 * is the outcome both of us are avoiding.
 */

/**
 * The largest string this will send.
 *
 * Base64 of 8 KiB is 11 KiB of escape sequence, which is already generous for a hash,
 * a branch name or a path — the four things that reach this. The bound exists because
 * some terminals cap the sequence length and truncate silently, and a *half* copied
 * path is worse than a refusal.
 */
export const OSC52_MAX_BYTES = 8192

/** The escape sequence itself: `ESC ] 52 ; c ; <base64> BEL`. */
export function osc52(text: string): string {
  return `\u001b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\u0007`
}

export interface CopyOutcome {
  /** Whether the sequence was written at all. */
  readonly sent: boolean
  /** What to put in front of the user. Always says what is uncertain. */
  readonly message: string
}

/**
 * Write `text` to the terminal's clipboard and report honestly.
 *
 * `what` names the thing — "hash", "path" — so the message reads as a sentence about
 * what just happened rather than as a generic acknowledgement.
 */
export function copyToClipboard(write: (data: string) => void, text: string, what: string): CopyOutcome {
  if (text.length === 0) return { sent: false, message: `nothing to copy` }
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > OSC52_MAX_BYTES) {
    return { sent: false, message: `${what} is too long to copy (${bytes} bytes)` }
  }
  write(osc52(text))
  return { sent: true, message: `${what} sent to clipboard (OSC 52 — ignored by some terminals)` }
}

/**
 * herdr's `write_osc52_bytes` (`src/selection.rs`): copy mode and mouse selection write
 * through the platform's own clipboard tool first — `pbcopy` on macOS; `wl-copy` under
 * Wayland, then `xclip` / `xsel` under X — and fall back to OSC 52 when none works.
 * Under SSH, a VS Code remote or WSL the local tool would fill the wrong machine's
 * clipboard (the point the header makes), so herdr goes straight to OSC 52 there, and
 * so does this. Resolves once the write is dispatched; `via` says which path took it.
 */
export async function writeClipboard(
  write: (data: string) => void,
  text: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ readonly ok: boolean; readonly via: 'native' | 'osc52' | 'none' }> {
  if (text.length === 0) return { ok: false, via: 'none' }
  const preferOsc52 =
    env['SSH_CONNECTION'] !== undefined || env['SSH_TTY'] !== undefined || env['VSCODE_IPC_HOOK_CLI'] !== undefined ||
    env['WSL_DISTRO_NAME'] !== undefined || env['WSL_INTEROP'] !== undefined
  if (!preferOsc52) {
    for (const [command, args] of nativeClipboardTools(env)) {
      if (await pipeTo(command, args, text)) return { ok: true, via: 'native' }
    }
  }
  write(osc52(text))
  return { ok: true, via: 'osc52' }
}

function nativeClipboardTools(env: NodeJS.ProcessEnv): readonly (readonly [string, readonly string[]])[] {
  if (process.platform === 'darwin') return [['pbcopy', []]]
  const tools: (readonly [string, readonly string[]])[] = []
  if (env['WAYLAND_DISPLAY'] !== undefined) tools.push(['wl-copy', ['--type', 'text/plain;charset=utf-8']])
  if (env['DISPLAY'] !== undefined) tools.push(['xclip', ['-selection', 'clipboard', '-in']], ['xsel', ['--clipboard', '--input']])
  return tools
}

async function pipeTo(command: string, args: readonly string[], text: string): Promise<boolean> {
  const { spawn } = await import('node:child_process')
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, [...args], { stdio: ['pipe', 'ignore', 'ignore'] })
    } catch {
      resolve(false)
      return
    }
    const timer = setTimeout(() => {
      child.kill()
      resolve(false)
    }, 2000)
    child.on('error', () => {
      clearTimeout(timer)
      resolve(false)
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      resolve(code === 0)
    })
    child.stdin?.end(text)
  })
}
