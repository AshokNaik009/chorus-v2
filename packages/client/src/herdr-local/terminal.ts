/**
 * herdr's direct terminal commands: `terminal attach`, `agent attach`,
 * `terminal session control|observe` and the help for their groups (`src/cli.rs`,
 * `src/cli/agent.rs`, `src/client/terminal_sessions.rs`).
 *
 * herdr serves these over its private client socket. That wire is excluded here, so they
 * run on our own protocol instead: subscribe to the pane's session, render each snapshot
 * as ANSI, and write input back. What a user or a script sees is herdr's: a full-screen
 * attach that detaches on `ctrl+b q` (and sends a literal `ctrl+b` on `ctrl+b ctrl+b`),
 * and newline-delimited `terminal.frame` / `terminal.closed` records with base64 ANSI.
 */
import { createInterface } from 'node:readline'
import { DaemonClient } from '@leap-chorus/daemon'
import { encodeWritePayload, type EventMessage, type TerminalSnapshot } from '@leap-chorus/protocol'
import { CSI, cursorTo, RESET_SGR, sgrSequence, type Style } from '@leap-chorus/tui'
import { attach } from '../attach.js'
import type { HerdrCliContext } from '../herdr-cli.js'
import { err, isHelp, out, request } from './common.js'

const CONTROL_USAGE = 'usage: herdr terminal session control <target> [--takeover] [--cols N] [--rows N]'
const OBSERVE_USAGE = 'usage: herdr terminal session observe <target> [--cols N] [--rows N]'
const CTRL_B = 0x02

function printTerminalHelp(): void {
  err('herdr terminal commands:\n')
  err('  herdr terminal attach <terminal_id> [--takeover]\n')
  err('  herdr terminal session control <target> [--takeover] [--cols N] [--rows N]\n')
  err('  herdr terminal session observe <target> [--cols N] [--rows N]\n')
  err('  herdr terminal title set <title>\n')
  err('  herdr terminal title clear\n')
  err('  detach from direct attach with ctrl+b q; send literal ctrl+b with ctrl+b ctrl+b\n')
}

export async function terminalGroup(args: readonly string[]): Promise<number> {
  if (args[0] === 'title') {
    err('usage: herdr terminal title <set <title>|clear>\n')
    return 2
  }
  printTerminalHelp()
  return isHelp(args[0]) ? 0 : 2
}

export async function terminalSessionGroup(args: readonly string[]): Promise<number> {
  err(`${CONTROL_USAGE}\n${OBSERVE_USAGE}\n`)
  return isHelp(args[0]) ? 0 : 2
}

/** A snapshot as the bytes that paint it on a terminal of its size. */
export function snapshotAnsi(snapshot: TerminalSnapshot): string {
  let text = `${RESET_SGR}`
  let style: Style | null = null
  snapshot.lines.forEach((line, y) => {
    text += cursorTo(0, y)
    for (const run of line.runs) {
      const next = { fg: run.fg, bg: run.bg, attrs: run.attrs }
      text += sgrSequence(style, next)
      style = next
      text += run.text
    }
    text += `${RESET_SGR}${CSI}K`
    style = null
  })
  text += cursorTo(snapshot.cursor.x, snapshot.cursor.y)
  text += snapshot.cursor.visible ? `${CSI}?25h` : `${CSI}?25l`
  return text
}

async function connectClient(context: HerdrCliContext): Promise<DaemonClient | null> {
  try {
    const attachment = await attach({ ...(context.dataRoot === undefined ? {} : { dataRoot: context.dataRoot }), noSpawn: true, clientName: 'herdr-terminal' })
    return attachment.client
  } catch {
    err(`herdr: no herdr server is running at ${context.socket}\n`)
    return null
  }
}

/** A terminal id, or the terminal behind a pane id or an agent target. */
async function resolveTerminal(client: DaemonClient, target: string, context: HerdrCliContext): Promise<string | null> {
  const direct = await client.call('session.get', { id: target }).catch(() => null)
  if (direct !== null) return direct.session.id
  const pane = await request(context, 'cli:terminal:resolve', 'pane.get', { pane_id: target })
  const fromPane = (pane.response.result?.['pane'] as { terminal_id?: string } | undefined)?.terminal_id
  if (typeof fromPane === 'string' && fromPane.length > 0) return fromPane
  const agent = await request(context, 'cli:terminal:resolve', 'agent.get', { target })
  const fromAgent = (agent.response.result?.['agent'] as { terminal_id?: string } | undefined)?.terminal_id
  return typeof fromAgent === 'string' && fromAgent.length > 0 ? fromAgent : null
}

/** herdr's `parse_attach_target`. */
function attachTarget(args: readonly string[], usage: string): { target: string; takeover: boolean } | number {
  const target = args[0]
  if (target === undefined) {
    err(`${usage}\n`)
    return 2
  }
  let takeover = false
  for (const arg of args.slice(1)) {
    if (arg === '--takeover') takeover = true
    else if (isHelp(arg)) {
      err(`${usage}\n`)
      return 0
    } else {
      err(`unknown option: ${arg}\n`)
      return 2
    }
  }
  return { target, takeover }
}

/**
 * The attach loop: the terminal takes the pane's session over at this terminal's size,
 * repaints on output, and forwards input until `ctrl+b q` or the session ends. The pane
 * gets its old size back on detach.
 */
async function runAttach(client: DaemonClient, id: string): Promise<number> {
  const stdin = process.stdin
  const stdout = process.stdout
  const first = await client.call('session.snapshot', { id })
  const original = { cols: first.snapshot.cols, rows: first.snapshot.rows }
  const size = (): { cols: number; rows: number } => ({ cols: stdout.columns || original.cols, rows: stdout.rows || original.rows })
  await client.call('session.subscribe', { id })
  await client.call('session.resize', { id, ...size() })

  let pending = false
  const paint = async (): Promise<void> => {
    pending = false
    const { snapshot } = await client.call('session.snapshot', { id })
    stdout.write(`${CSI}?2026h${snapshotAnsi(snapshot)}${CSI}?2026l`)
  }
  const schedule = (): void => {
    if (pending) return
    pending = true
    setTimeout(() => void paint().catch(() => undefined), 16)
  }

  stdout.write(`${CSI}?1049h${CSI}2J`)
  if (stdin.isTTY === true) stdin.setRawMode(true)
  stdin.resume()

  return await new Promise<number>((resolveDone) => {
    let prefix = false
    let finished = false
    const finish = (code: number, message?: string): void => {
      if (finished) return
      finished = true
      off()
      clearInterval(alive)
      stdin.off('data', onData)
      stdout.off('resize', onResize)
      if (stdin.isTTY === true) stdin.setRawMode(false)
      stdin.pause()
      stdout.write(`${RESET_SGR}${CSI}?25h${CSI}?1049l`)
      if (message !== undefined) err(message)
      void client
        .call('session.resize', { id, ...original })
        .catch(() => undefined)
        .finally(() => {
          client.close()
          resolveDone(code)
        })
    }
    const off = client.onEvent((event: EventMessage) => {
      if (event.event === 'session.output' && event.id === id) schedule()
      else if (event.event === 'session.exit' && event.id === id) finish(0)
      else if (event.event === 'daemon.shutdown') finish(0)
    })
    const onResize = (): void => {
      void client.call('session.resize', { id, ...size() }).then(schedule, () => undefined)
    }
    const onData = (chunk: Buffer): void => {
      const bytes: number[] = []
      for (const byte of chunk) {
        if (prefix) {
          prefix = false
          if (byte === 0x71 /* q */) {
            finish(0)
            return
          }
          if (byte === CTRL_B) bytes.push(CTRL_B)
          else bytes.push(CTRL_B, byte)
          continue
        }
        if (byte === CTRL_B) prefix = true
        else bytes.push(byte)
      }
      if (bytes.length > 0) void client.call('session.write', { id, ...encodeWritePayload(Uint8Array.from(bytes)) }).catch(() => undefined)
    }
    stdin.on('data', onData)
    stdout.on('resize', onResize)
    // Closing a pane destroys its session without an exit event to a non-owner.
    const alive = setInterval(() => void client.call('session.get', { id }).catch(() => finish(0)), 1000)
    schedule()
  })
}

async function attachTo(target: string, context: HerdrCliContext): Promise<number> {
  const client = await connectClient(context)
  if (client === null) return 1
  const id = await resolveTerminal(client, target, context)
  if (id === null) {
    client.close()
    err(`${JSON.stringify({ error: { code: 'terminal_not_found', message: `terminal ${target} not found` } })}\n`)
    return 1
  }
  try {
    return await runAttach(client, id)
  } catch (error) {
    client.close()
    err(`herdr: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

/** `terminal attach <terminal_id> [--takeover]`. */
export async function terminalAttach(args: readonly string[], context: HerdrCliContext): Promise<number> {
  const parsed = attachTarget(args, 'usage: herdr terminal attach <terminal_id> [--takeover]')
  if (typeof parsed === 'number') return parsed
  return await attachTo(parsed.target, context)
}

/** `agent attach <target> [--takeover]`: resolve the agent's terminal, then attach. */
export async function agentAttach(args: readonly string[], context: HerdrCliContext): Promise<number> {
  const parsed = attachTarget(args, 'usage: herdr agent attach <target> [--takeover]')
  if (typeof parsed === 'number') return parsed
  const { response } = await request(context, 'cli:agent:attach:resolve', 'agent.get', { target: parsed.target })
  if (response.error !== undefined) {
    err(`${JSON.stringify(response)}\n`)
    return 1
  }
  const terminal = (response.result?.['agent'] as { terminal_id?: unknown } | undefined)?.terminal_id
  if (typeof terminal !== 'string') {
    err('agent attach failed: response did not include terminal_id\n')
    return 1
  }
  return await attachTo(terminal, context)
}

// ---- terminal session control | observe ---------------------------------------------

function dimension(raw: string, flag: string): number | string {
  const value = /^\d+$/u.test(raw) ? Number(raw) : Number.NaN
  if (!Number.isInteger(value) || value > 65_535) return `${flag} must be an integer between 1 and 65535`
  if (value === 0) return `${flag} must be greater than 0`
  return value
}

export async function terminalSession(mode: 'control' | 'observe', args: readonly string[], context: HerdrCliContext): Promise<number> {
  const usage = mode === 'control' ? CONTROL_USAGE : OBSERVE_USAGE
  if (isHelp(args[0])) {
    err(`${usage}\n`)
    return 0
  }
  const target = args[0]
  if (target === undefined) {
    err(`${usage}\n`)
    return 2
  }
  let cols = 120
  let rows = 40
  for (let i = 1; i < args.length; i++) {
    const arg = args[i] as string
    if (arg === '--takeover' && mode === 'control') continue
    if (arg === '--cols' || arg === '--rows') {
      const raw = args[++i]
      if (raw === undefined) {
        err(`${usage}\n`)
        return 2
      }
      const value = dimension(raw, arg)
      if (typeof value === 'string') {
        err(`Error: ${value}\n`)
        return 1
      }
      if (arg === '--cols') cols = value
      else rows = value
      continue
    }
    if (isHelp(arg)) {
      err(`${usage}\n`)
      return 0
    }
    err(`unknown terminal session ${mode} option: ${arg}\n${usage}\n`)
    return 2
  }

  const client = await connectClient(context)
  if (client === null) return 1
  const id = await resolveTerminal(client, target, context)
  if (id === null) {
    client.close()
    err(`herdr: terminal ${target} not found\n`)
    return 1
  }
  const first = await client.call('session.snapshot', { id })
  const original = { cols: first.snapshot.cols, rows: first.snapshot.rows }
  await client.call('session.subscribe', { id })
  if (mode === 'control') await client.call('session.resize', { id, cols, rows })

  const frame = async (): Promise<void> => {
    const { snapshot } = await client.call('session.snapshot', { id })
    out(`${JSON.stringify({
      type: 'terminal.frame',
      seq: snapshot.sequence,
      encoding: 'ansi',
      width: snapshot.cols,
      height: snapshot.rows,
      full: true,
      bytes: Buffer.from(snapshotAnsi(snapshot), 'utf8').toString('base64')
    })}\n`)
  }

  return await new Promise<number>((resolveDone) => {
    let pending = false
    let finished = false
    let lines: ReturnType<typeof createInterface> | null = null
    const finish = (reason: string | null): void => {
      if (finished) return
      finished = true
      off()
      clearInterval(alive)
      lines?.close()
      if (reason !== null) out(`${JSON.stringify({ type: 'terminal.closed', reason })}\n`)
      const restore = mode === 'control' ? client.call('session.resize', { id, ...original }).catch(() => undefined) : Promise.resolve()
      void restore.finally(() => {
        client.close()
        resolveDone(0)
      })
    }
    const schedule = (): void => {
      if (pending) return
      pending = true
      setTimeout(() => {
        pending = false
        void frame().catch(() => undefined)
      }, 16)
    }
    const off = client.onEvent((event: EventMessage) => {
      if (event.event === 'session.output' && event.id === id) schedule()
      else if (event.event === 'session.exit' && event.id === id) finish('terminal_exited')
      else if (event.event === 'daemon.shutdown') finish(event.reason)
    })
    const alive = setInterval(() => void client.call('session.get', { id }).catch(() => finish('terminal_closed')), 1000)
    schedule()
    if (mode === 'control') {
      lines = createInterface({ input: process.stdin })
      lines.on('line', (line) => {
        if (line.trim().length === 0) return
        let command: Record<string, unknown>
        try {
          command = JSON.parse(line) as Record<string, unknown>
        } catch (error) {
          err(`herdr: terminal session control input ignored: ${error instanceof Error ? error.message : String(error)}\n`)
          return
        }
        switch (command['type']) {
          case 'terminal.input': {
            const bytes = typeof command['bytes'] === 'string' ? Buffer.from(command['bytes'], 'base64') : Buffer.from(typeof command['text'] === 'string' ? command['text'] : '', 'utf8')
            if (bytes.length > 0) void client.call('session.write', { id, ...encodeWritePayload(bytes) }).catch(() => undefined)
            return
          }
          case 'terminal.resize': {
            const nextCols = Number(command['cols'])
            const nextRows = Number(command['rows'])
            if (Number.isInteger(nextCols) && Number.isInteger(nextRows) && nextCols > 0 && nextRows > 0) void client.call('session.resize', { id, cols: nextCols, rows: nextRows }).then(schedule, () => undefined)
            else err('herdr: terminal session control input ignored: terminal.resize needs positive cols and rows\n')
            return
          }
          case 'terminal.release':
            finish(null)
            return
          case 'terminal.scroll':
          case 'terminal.mouse':
            err(`herdr: terminal session control input ignored: ${String(command['type'])} is not supported by this host\n`)
            return
          default:
            err(`herdr: terminal session control input ignored: unknown variant \`${String(command['type'])}\`\n`)
        }
      })
      lines.on('close', () => finish(null))
    }
  })
}
