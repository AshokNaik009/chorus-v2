/**
 * herdr config keys that are presentation in the client: `ui.window_title`,
 * `ui.tab_bar_right`, and `ui.toast.delivery`'s terminal and system notifications.
 *
 * Each follows herdr's own implementation (`src/config/window_title.rs`,
 * `src/app/tab_bar_status.rs`, `src/terminal_notify.rs`, `src/platform/*`), kept apart
 * from `app.ts` because none of it touches the session model.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { hostname as osHostname } from 'node:os'
import type { TabBarRightEntry, WindowTitlePart } from '@leap-chorus/core'

/** herdr's `MAX_WINDOW_TITLE_CHARS`. */
const MAX_WINDOW_TITLE_CHARS = 200

/** herdr's `sanitize_window_title_text`: no ESC, BEL, ST or controls; 200 characters; trimmed. */
export function sanitizeTitle(value: string): string | null {
  const kept = [...value].filter((ch) => {
    const code = ch.codePointAt(0) ?? 0
    return code !== 0x1b && code !== 0x07 && code !== 0x9c && !(code < 0x20 || (code >= 0x7f && code < 0xa0))
  })
  const text = kept.slice(0, MAX_WINDOW_TITLE_CHARS).join('').trim()
  return text.length === 0 ? null : text
}

/** A program's own title with its spinner frame dropped (Claude Code's `⠋ task`). */
export function stripSpinner(title: string): string {
  return title.replace(/^[⠀-⣿✳✶✻✽·*✢✳✶✻✽]+\s*/u, '')
}

export interface WindowTitleContext {
  readonly workspace: string
  readonly tab: string
  /** The focused pane's manual name, empty when it has none. */
  readonly pane: string
  readonly terminalTitle: string
}

let cachedHostname: string | null = null
function hostname(): string {
  cachedHostname ??= osHostname().replace(/\.local$/u, '')
  return cachedHostname
}

/** Render a parsed `ui.window_title`, or null when there is nothing to show. */
export function renderWindowTitle(parts: readonly WindowTitlePart[], context: WindowTitleContext): string | null {
  const text = parts
    .map((part) => {
      if ('literal' in part) return part.literal
      switch (part.token) {
        case 'hostname':
          return hostname()
        case 'workspace':
          return context.workspace
        case 'tab':
          return context.tab
        case 'pane':
          return context.pane
        case 'terminal_title':
          return stripSpinner(context.terminalTitle)
      }
    })
    .join('')
  return sanitizeTitle(text)
}

/** OSC 2, which every terminal takes as the window title. */
export function windowTitleSequence(title: string): string {
  return `\u001b]2;${title}\u0007`
}

// ---------------------------------------------------------------------------
// strftime, for `ui.tab_bar_right` datetime entries
// ---------------------------------------------------------------------------

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

/** The strftime subset `config.ts`'s `STRFTIME_CONVERSIONS` accepts, in local time. */
export function formatStrftime(format: string, date: Date): string {
  const pad = (value: number, width = 2, fill = '0'): string => `${value}`.padStart(width, fill)
  const hour12 = date.getHours() % 12 === 0 ? 12 : date.getHours() % 12
  const start = new Date(date.getFullYear(), 0, 1)
  const dayOfYear = Math.floor((date.getTime() - start.getTime()) / 86_400_000) + 1
  let out = ''
  for (let i = 0; i < format.length; i += 1) {
    const ch = format[i] as string
    if (ch !== '%' || i + 1 >= format.length) {
      out += ch
      continue
    }
    i += 1
    const spec = format[i] as string
    switch (spec) {
      case 'a': out += (DAYS[date.getDay()] as string).slice(0, 3); break
      case 'A': out += DAYS[date.getDay()] as string; break
      case 'b': out += (MONTHS[date.getMonth()] as string).slice(0, 3); break
      case 'B': out += MONTHS[date.getMonth()] as string; break
      case 'd': out += pad(date.getDate()); break
      case 'e': out += pad(date.getDate(), 2, ' '); break
      case 'H': out += pad(date.getHours()); break
      case 'I': out += pad(hour12); break
      case 'j': out += pad(dayOfYear, 3); break
      case 'k': out += pad(date.getHours(), 2, ' '); break
      case 'l': out += pad(hour12, 2, ' '); break
      case 'm': out += pad(date.getMonth() + 1); break
      case 'M': out += pad(date.getMinutes()); break
      case 'p': out += date.getHours() < 12 ? 'AM' : 'PM'; break
      case 'P': out += date.getHours() < 12 ? 'am' : 'pm'; break
      case 'S': out += pad(date.getSeconds()); break
      case 'y': out += pad(date.getFullYear() % 100); break
      case 'Y': out += `${date.getFullYear()}`; break
      case 'Z': out += Intl.DateTimeFormat(undefined, { timeZoneName: 'short' }).formatToParts(date).find((p) => p.type === 'timeZoneName')?.value ?? ''; break
      case '%': out += '%'; break
      default: out += `%${spec}`
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// `ui.tab_bar_right`
// ---------------------------------------------------------------------------

/** herdr's `sanitize_status_text`: no controls, no bidi or zero-width format characters. */
export function sanitizeStatusText(value: string): string | null {
  const text = [...value]
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0
      if (code < 0x20 || (code >= 0x7f && code < 0xa0)) return false
      // Bidi overrides and isolates, zero-width joiners and marks.
      return !((code >= 0x200b && code <= 0x200f) || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069) || code === 0xfeff)
    })
    .join('')
    .trim()
  return text.length === 0 ? null : text
}

/** Strip ANSI CSI/OSC/DCS sequences from command output before taking its last line. */
function stripControlSequences(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu, '')
    .replace(/\u001b[P^_X][^\u001b]*\u001b\\/gu, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '')
    .replace(/\u001b[@-_]/gu, '')
}

/**
 * The right-hand side of the tab row: herdr's `TabBarStatusSegment`s.
 *
 * Commands run through the shell every `interval_seconds`, are killed after
 * `timeout_seconds`, and show their last non-empty output line; datetimes refresh each
 * second. `onChange` asks for a repaint when a value changes.
 */
export class TabBarRight {
  private readonly commandText = new Map<number, string | null>()
  private readonly timers: NodeJS.Timeout[] = []
  private readonly children = new Set<ChildProcess>()
  private lastDatetimes = ''
  private disposed = false

  constructor(
    readonly entries: readonly TabBarRightEntry[],
    readonly separator: string,
    private readonly onChange: () => void
  ) {
    entries.forEach((entry, index) => {
      if (entry.type === 'command') {
        const run = (): void => this.runCommand(index, entry.command, entry.timeoutSeconds)
        run()
        const timer = setInterval(run, entry.intervalSeconds * 1000)
        timer.unref()
        this.timers.push(timer)
      }
    })
    if (entries.some((entry) => entry.type === 'datetime')) {
      const timer = setInterval(() => {
        const now = this.datetimeKey()
        if (now !== this.lastDatetimes) {
          this.lastDatetimes = now
          this.onChange()
        }
      }, 1000)
      timer.unref()
      this.timers.push(timer)
    }
  }

  private datetimeKey(): string {
    const now = new Date()
    return this.entries.map((entry) => (entry.type === 'datetime' ? formatStrftime(entry.format, now) : '')).join('\u0000')
  }

  private runCommand(index: number, command: string, timeoutSeconds: number): void {
    if (this.disposed) return
    const child = spawn(process.env['SHELL'] ?? '/bin/sh', ['-c', command], { stdio: ['ignore', 'pipe', 'ignore'], detached: true })
    this.children.add(child)
    let output = ''
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      // Keep only the tail: a status command that floods must not grow the client.
      output = (output + chunk).slice(-8192)
    })
    const timer = setTimeout(() => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }, timeoutSeconds * 1000)
    timer.unref()
    const settle = (text: string | null): void => {
      clearTimeout(timer)
      this.children.delete(child)
      if (this.disposed) return
      if (this.commandText.get(index) !== text) {
        this.commandText.set(index, text)
        this.onChange()
      }
    }
    child.on('error', () => settle(null))
    child.on('close', (code, signal) => {
      if (signal !== null) return settle(null)
      const lines = stripControlSequences(output).split(/\r?\n/u).map((line) => sanitizeStatusText(line)).filter((line): line is string => line !== null)
      settle(code === 0 || lines.length > 0 ? (lines[lines.length - 1] ?? null) : null)
    })
  }

  /** The visible segments, in order. `ZOOM` only while the tab is zoomed, as herdr. */
  segments(zoomed: boolean): { text: string; accent: boolean }[] {
    const now = new Date()
    const out: { text: string; accent: boolean }[] = []
    this.entries.forEach((entry, index) => {
      let text: string | null = null
      switch (entry.type) {
        case 'zoom':
          if (zoomed) out.push({ text: 'ZOOM', accent: true })
          return
        case 'hostname':
          text = sanitizeStatusText(hostname())
          break
        case 'datetime':
          text = sanitizeStatusText(formatStrftime(entry.format, now))
          break
        case 'text':
          text = sanitizeStatusText(entry.text)
          break
        case 'command':
          text = this.commandText.get(index) ?? null
          break
      }
      if (text !== null && text.length > 0) out.push({ text, accent: false })
    })
    return out
  }

  /** herdr's `sanitize_separator`: printable characters only. */
  separatorText(): string {
    return [...this.separator].filter((ch) => (ch.codePointAt(0) ?? 0) >= 0x20 && ch !== '\u007f').join('')
  }

  dispose(): void {
    this.disposed = true
    for (const timer of this.timers) clearInterval(timer)
    for (const child of this.children) {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }
    this.children.clear()
  }
}

// ---------------------------------------------------------------------------
// `ui.toast.delivery = "terminal" | "system"`
// ---------------------------------------------------------------------------

function sanitizeNotificationText(text: string): string {
  return [...text]
    .filter((ch) => ch !== '\u001b' && ch !== '\u0007' && ch !== '\u009c')
    .map((ch) => (ch === '\n' || ch === '\r' || ch === '\t' ? ' ' : ch))
    .join('')
}

/**
 * herdr's `terminal_notify::show_notification`: OSC 9 for Ghostty, iTerm2 and WezTerm,
 * OSC 99 for kitty, wrapped for tmux passthrough. Null when the terminal is not one that
 * shows them (herdr sends nothing then either).
 */
export function terminalNotificationSequence(env: NodeJS.ProcessEnv, title: string, body: string | null): string | null {
  const program = env['TERM_PROGRAM']
  const term = env['TERM'] ?? ''
  let backend: 'osc9' | 'osc99' | null = null
  if (program === 'ghostty' || program === 'iTerm.app' || program === 'WezTerm') backend = 'osc9'
  else if (env['KITTY_WINDOW_ID'] !== undefined) backend = 'osc99'
  else if (term === 'xterm-ghostty' || term.includes('wezterm')) backend = 'osc9'
  else if (term === 'xterm-kitty') backend = 'osc99'
  if (backend === null) return null
  const safeTitle = sanitizeNotificationText(title)
  const safeBody = body === null || body.length === 0 ? null : sanitizeNotificationText(body)
  const sequence =
    backend === 'osc9'
      ? `\u001b]9;${safeBody === null ? safeTitle : `${safeTitle}: ${safeBody}`}\u001b\\`
      : safeBody === null
        ? `\u001b]99;;${safeTitle}\u001b\\`
        : `\u001b]99;i=1:d=0;${safeTitle}\u001b\\\u001b]99;i=1:p=body;${safeBody}\u001b\\`
  if (env['TMUX'] === undefined) return sequence
  return `\u001bPtmux;${sequence.replace(/\u001b/gu, '\u001b\u001b')}\u001b\\`
}

/**
 * herdr's `show_desktop_notification`: `terminal-notifier` or `osascript` on macOS,
 * `notify-send` on Linux with a display. Fire and forget.
 */
export function showSystemNotification(title: string, body: string | null): void {
  const run = (command: string, args: string[]): Promise<boolean> =>
    new Promise((resolve) => {
      const child = spawn(command, args, { stdio: 'ignore' })
      child.on('error', () => resolve(false))
      child.on('close', (code) => resolve(code === 0))
    })
  if (process.platform === 'darwin') {
    void run('terminal-notifier', ['-title', title, ...(body === null ? [] : ['-message', body])]).then((ok) => {
      if (ok) return
      const quote = (text: string): string => JSON.stringify(text)
      void run('osascript', ['-e', `display notification ${quote(body ?? '')} with title ${quote(title)}`])
    })
    return
  }
  if (process.platform === 'linux' && (process.env['DISPLAY'] !== undefined || process.env['WAYLAND_DISPLAY'] !== undefined)) {
    void run('notify-send', [title, ...(body === null ? [] : [body])])
  }
}
