/**
 * herdr's named sessions (`src/session.rs`, `src/cli.rs` `run_session_command`) over
 * our data roots.
 *
 * herdr keeps the default session in its config dir and a named one under
 * `<config dir>/sessions/<name>`, each with its own server and socket. Ours is the same
 * shape one level over: the default session is the data root, a named one is
 * `<data root>/sessions/<name>`, each with its own daemon (`--session NAME`,
 * `HERDR_SESSION`). Names, messages, JSON and exit codes are herdr's.
 */
import { readdirSync, rmSync, statSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { herdrSocketPath, resolveDaemonPaths, resolveDataRoot } from '@leap-chorus/daemon'
import { sendHerdrRequest, type HerdrCliContext } from '../herdr-cli.js'
import { err, isHelp, out } from './common.js'

export const DEFAULT_SESSION_NAME = 'default'
const MAX_SESSION_NAME_LEN = 64
const STOP_WAIT_TIMEOUT_MS = 15_000

/** herdr's `validate_name`. */
export function validateSessionName(name: string): string | null {
  if (name.length === 0) return 'session name cannot be empty'
  if (Buffer.byteLength(name) > MAX_SESSION_NAME_LEN) return `session name cannot be longer than ${MAX_SESSION_NAME_LEN} bytes`
  if (name === '.' || name === '..') return 'session name cannot be . or ..'
  if (!/^[A-Za-z0-9._-]+$/u.test(name)) return "session name may only contain ASCII letters, numbers, '.', '_' and '-'"
  return null
}

/** herdr's `active_name`: `HERDR_SESSION` unless it is `default` or invalid. */
export function activeSessionName(env: NodeJS.ProcessEnv): string | null {
  const name = env['HERDR_SESSION']
  if (name === undefined || name === DEFAULT_SESSION_NAME || validateSessionName(name) !== null) return null
  return name
}

/** The data root of a session: the default root, or `sessions/<name>` under it. */
export function sessionDataRoot(name: string | null, env: NodeJS.ProcessEnv = process.env): string {
  const root = resolveDataRoot(env)
  return name === null || name === DEFAULT_SESSION_NAME ? root : join(root, 'sessions', name)
}

const socketFor = (dataRoot: string): string => herdrSocketPath(resolveDaemonPaths({ dataRoot }))

/** Connect and hang up: running, not running, or an error that is neither. */
function probe(socket: string): Promise<{ running: boolean; error: string | null }> {
  return new Promise((resolveProbe) => {
    const stream = connect(socket)
    stream.on('connect', () => {
      stream.destroy()
      resolveProbe({ running: true, error: null })
    })
    stream.on('error', (error: NodeJS.ErrnoException) => {
      const dead = error.code === 'ENOENT' || error.code === 'ECONNREFUSED'
      resolveProbe({ running: false, error: dead ? null : error.message })
    })
  })
}

interface SessionInfo {
  name: string
  default: boolean
  running: boolean
  connection_error?: string
  socket_path: string
  session_dir: string
}

async function sessionInfo(name: string | null, env: NodeJS.ProcessEnv): Promise<SessionInfo> {
  const dir = sessionDataRoot(name, env)
  const socket = socketFor(dir)
  const state = await probe(socket)
  return {
    name: name ?? DEFAULT_SESSION_NAME,
    default: name === null,
    running: state.running,
    ...(state.error === null ? {} : { connection_error: state.error }),
    socket_path: socket,
    session_dir: dir
  }
}

function sessionNames(env: NodeJS.ProcessEnv): string[] {
  let entries
  try {
    entries = readdirSync(join(resolveDataRoot(env), 'sessions'), { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((entry) => entry.isDirectory() && entry.name !== DEFAULT_SESSION_NAME && validateSessionName(entry.name) === null)
    .map((entry) => entry.name)
    .sort()
}

function printSessionError(code: string, message: string): void {
  err(`${JSON.stringify({ error: { code, message } })}\n`)
}

function printSessionHelp(): void {
  err('herdr session commands:\n')
  err('  herdr session list [--json]\n')
  err('  herdr session attach <name>\n')
  err('  herdr session stop <name> [--json]\n')
  err('  herdr session delete <name> [--json]\n')
  err("  use 'default' as <name> to target the default session for stop\n")
}

export async function sessionGroup(args: readonly string[]): Promise<number> {
  printSessionHelp()
  return isHelp(args[0]) ? 0 : 2
}

export async function sessionList(args: readonly string[], context: HerdrCliContext): Promise<number> {
  const json = args.length === 1 && args[0] === '--json'
  if (args.length > 0 && !json) {
    err('usage: herdr session list [--json]\n')
    return 2
  }
  const sessions = [await sessionInfo(null, context.env)]
  for (const name of sessionNames(context.env)) sessions.push(await sessionInfo(name, context.env))
  if (json) {
    out(`${JSON.stringify({ sessions })}\n`)
    return 0
  }
  out(`${'name'.padEnd(20)} ${'status'.padEnd(8)} ${'directory'.padEnd(48)} socket\n`)
  for (const session of sessions) {
    const state = session.connection_error !== undefined ? 'unavailable' : session.running ? 'running' : 'stopped'
    out(`${session.name.padEnd(20)} ${state.padEnd(8)} ${session.session_dir.padEnd(48)} ${session.socket_path}\n`)
    if (session.connection_error !== undefined) out(`  ${session.connection_error}\n`)
  }
  return 0
}

/** herdr's `session attach <name>`: launch the TUI on that session. */
export async function sessionAttach(args: readonly string[], context: HerdrCliContext): Promise<number> {
  const usage = 'usage: herdr session attach <name>\n'
  if (isHelp(args[0])) {
    err(usage)
    return 0
  }
  if (args.length !== 1) {
    err(usage)
    return 2
  }
  const name = args[0] as string
  const invalid = name === DEFAULT_SESSION_NAME ? null : validateSessionName(name)
  if (invalid !== null) {
    err(`${invalid}\n`)
    return 2
  }
  if (context.launch === undefined) {
    err('session attach needs a terminal client\n')
    return 1
  }
  return await context.launch(sessionDataRoot(name, context.env))
}

/** herdr's `parse_session_name_and_json`. */
function nameAndJson(args: readonly string[], usage: string): { name: string; json: boolean } | null {
  let name: string | undefined
  let json = false
  let ended = false
  for (const arg of args) {
    if (!ended && arg === '--') ended = true
    else if (!ended && arg === '--json') json = true
    else if (name === undefined) name = arg
    else {
      err(`${usage}\n`)
      return null
    }
  }
  if (name === undefined) {
    err(`${usage}\n`)
    return null
  }
  return { name, json }
}

export async function sessionStop(args: readonly string[], context: HerdrCliContext): Promise<number> {
  const parsed = nameAndJson(args, 'usage: herdr session stop <name> [--json]')
  if (parsed === null) return 2
  const target = parsed.name === DEFAULT_SESSION_NAME ? null : parsed.name
  if (target !== null) {
    const invalid = validateSessionName(target)
    if (invalid !== null) {
      printSessionError('invalid_session_name', invalid)
      return 1
    }
  }
  const socket = socketFor(sessionDataRoot(target, context.env))
  const label = `session ${target ?? DEFAULT_SESSION_NAME}`
  try {
    const response = (await sendHerdrRequest(socket, { id: 'cli:session:stop', method: 'server.stop', params: {} }, STOP_WAIT_TIMEOUT_MS)) as { error?: unknown }
    if (response.error !== undefined) {
      printSessionError('session_stop_failed', JSON.stringify(response.error))
      return 1
    }
  } catch (error) {
    printSessionError('session_stop_failed', `${label} is not running or cannot be reached at ${socket}: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  const deadline = Date.now() + STOP_WAIT_TIMEOUT_MS
  while ((await probe(socket)).running) {
    if (Date.now() >= deadline) {
      printSessionError('session_stop_failed', `${label} did not stop within ${STOP_WAIT_TIMEOUT_MS}ms; sockets are still reachable at ${socket}`)
      return 1
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
  const session = await sessionInfo(target, context.env)
  out(parsed.json ? `${JSON.stringify({ stopped: true, session })}\n` : `stopped session ${session.name}\n`)
  return 0
}

export async function sessionDelete(args: readonly string[], context: HerdrCliContext): Promise<number> {
  const parsed = nameAndJson(args, 'usage: herdr session delete <name> [--json]')
  if (parsed === null) return 2
  const { name } = parsed
  const fail = (message: string): number => {
    printSessionError('session_delete_failed', message)
    return 1
  }
  if (name === DEFAULT_SESSION_NAME) return fail('deleting the default session is not supported')
  const invalid = validateSessionName(name)
  if (invalid !== null) return fail(invalid)
  const sessionsDir = join(resolveDataRoot(context.env), 'sessions')
  let exact = false
  try {
    exact = readdirSync(sessionsDir).includes(name)
  } catch {
    exact = false
  }
  if (!exact) {
    // A case-insensitive filesystem can resolve another spelling; never delete that.
    try {
      statSync(join(sessionsDir, name))
      return fail(`session ${name} does not match an exact session name; use the spelling shown by \`herdr session list\``)
    } catch {
      // Nothing there: deleting nothing succeeds, as in herdr.
    }
  }
  const info = await sessionInfo(name, context.env)
  if (exact) {
    if (info.running) return fail(`session ${name} is running; stop it before deleting`)
    try {
      rmSync(join(sessionsDir, name), { recursive: true, force: true })
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error))
    }
  }
  out(parsed.json ? `${JSON.stringify({ deleted: true, session: info })}\n` : `deleted session ${info.name}\n`)
  return 0
}
