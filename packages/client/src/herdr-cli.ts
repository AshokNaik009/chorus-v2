/**
 * herdr's CLI, table-driven, over herdr's socket (`daemon/src/herdr-api/`).
 *
 * Each entry maps herdr's argv to a request exactly as herdr's own projection does;
 * the test table in herdr's `src/cli/pane.rs` (`cli:pane:split` → `pane.split` with
 * `focus: false, right_click: "herdr"`, `pane run` → `pane.send_input` with
 * `keys: ["Enter"]`) is the reference. The response is printed as herdr prints it
 * (`src/cli.rs` `print_response`): the whole envelope as one compact JSON line, on
 * stdout with exit 0, or on stderr with exit 1 when it carries an error. Usage errors
 * exit 2 without connecting.
 *
 * `scripts/herdr-parity.mjs` reads `HERDR_COMMANDS` to count CLI parity.
 */
import { connect } from 'node:net'
import { herdrSocketPath, resolveDaemonPaths } from '@leap-chorus/daemon'

type FlagKind = 'string' | 'number' | 'bool' | 'env' | 'list' | 'pane' | 'workspace' | 'tab'
interface Flag {
  readonly param: string
  readonly kind: FlagKind
  /** For `bool` flags that set a fixed value (`--on` → mode "on"). */
  readonly value?: unknown
  readonly choices?: readonly string[]
  /** Rewrites the value (`recent-unwrapped` → `recent_unwrapped`). */
  readonly map?: (value: string) => unknown
}
type PositionalKind = 'pane' | 'tab' | 'workspace' | 'string' | 'text' | 'keys'
interface Positional {
  readonly param: string
  readonly kind: PositionalKind
  readonly optional?: boolean
}
export interface HerdrCommand {
  readonly path: readonly string[]
  readonly method: string
  readonly id?: string
  readonly positionals?: readonly Positional[]
  readonly flags?: Readonly<Record<string, Flag>>
  /**
   * `--pane ID` / `--current` / positional pane resolution. `defaultCaller` uses the
   * calling pane's `HERDR_PANE_ID` when no target is given, as herdr does for
   * `pane split` and `pane current`.
   */
  readonly paneTarget?: {
    readonly param: string
    readonly defaultCaller?: boolean
    /**
     * What a winning `--current` means. `caller` (the default): `HERDR_PANE_ID`, a usage
     * error without one. `lenient`: `HERDR_PANE_ID`, or no target without one (herdr's
     * `layout`, `process-info`, `edges`). `focused`: no target, so the server uses the
     * focused pane (herdr's `neighbor`, `focus`, `resize`, `swap`, whose `--current`
     * clears the field).
     */
    readonly current?: 'caller' | 'lenient' | 'focused'
  }
  /** The method, when it depends on the arguments (`pane focus --direction`). */
  readonly methodFor?: (params: Record<string, unknown>) => string
  readonly defaults?: Readonly<Record<string, unknown>>
  readonly finish?: (params: Record<string, unknown>) => Record<string, unknown>
  /** Blocks until the server answers (`--timeout` is the only limit), as herdr's waits do. */
  readonly waits?: boolean
}

const DIRECTIONS4 = ['left', 'right', 'up', 'down'] as const
const kebabToSnake = (value: string): string => value.replace(/-/gu, '_')

export const HERDR_COMMANDS: readonly HerdrCommand[] = [
  // ---- workspaces
  { path: ['workspace', 'list'], method: 'workspace.list' },
  {
    path: ['workspace', 'create'], method: 'workspace.create',
    flags: { '--cwd': { param: 'cwd', kind: 'string' }, '--label': { param: 'label', kind: 'string' }, '--env': { param: 'env', kind: 'env' }, '--focus': { param: 'focus', kind: 'bool', value: true }, '--no-focus': { param: 'focus', kind: 'bool', value: false } },
    defaults: { focus: false }
  },
  { path: ['workspace', 'get'], method: 'workspace.get', positionals: [{ param: 'workspace_id', kind: 'workspace' }] },
  { path: ['workspace', 'focus'], method: 'workspace.focus', positionals: [{ param: 'workspace_id', kind: 'workspace' }] },
  { path: ['workspace', 'rename'], method: 'workspace.rename', positionals: [{ param: 'workspace_id', kind: 'workspace' }, { param: 'label', kind: 'text' }] },
  {
    path: ['workspace', 'close'], method: 'workspace.close', positionals: [{ param: 'workspace_id', kind: 'workspace' }],
    flags: { '--group': { param: 'close_group', kind: 'bool', value: true } }
  },

  // ---- tabs
  { path: ['tab', 'list'], method: 'tab.list', flags: { '--workspace': { param: 'workspace_id', kind: 'workspace' } } },
  {
    path: ['tab', 'create'], method: 'tab.create',
    flags: { '--workspace': { param: 'workspace_id', kind: 'workspace' }, '--cwd': { param: 'cwd', kind: 'string' }, '--label': { param: 'label', kind: 'string' }, '--env': { param: 'env', kind: 'env' }, '--focus': { param: 'focus', kind: 'bool', value: true }, '--no-focus': { param: 'focus', kind: 'bool', value: false } },
    defaults: { focus: false }
  },
  { path: ['tab', 'get'], method: 'tab.get', positionals: [{ param: 'tab_id', kind: 'tab' }] },
  { path: ['tab', 'focus'], method: 'tab.focus', positionals: [{ param: 'tab_id', kind: 'tab' }] },
  { path: ['tab', 'rename'], method: 'tab.rename', positionals: [{ param: 'tab_id', kind: 'tab' }, { param: 'label', kind: 'text' }] },
  { path: ['tab', 'close'], method: 'tab.close', positionals: [{ param: 'tab_id', kind: 'tab' }] },

  // ---- panes
  { path: ['pane', 'list'], method: 'pane.list', flags: { '--workspace': { param: 'workspace_id', kind: 'workspace' } } },
  { path: ['pane', 'current'], method: 'pane.current', paneTarget: { param: 'caller_pane_id', defaultCaller: true } },
  { path: ['pane', 'get'], method: 'pane.get', positionals: [{ param: 'pane_id', kind: 'pane' }] },
  {
    // herdr's `pane focus` is `--direction` only (`pane.focus_direction`); a positional
    // pane id without one is ours, kept for scripts written against the first slice.
    path: ['pane', 'focus'], method: 'pane.focus', id: 'cli:pane:focus',
    positionals: [{ param: 'pane_id', kind: 'pane', optional: true }], paneTarget: { param: 'pane_id', current: 'focused' },
    flags: { '--direction': { param: 'direction', kind: 'string', choices: DIRECTIONS4 } },
    methodFor: (params) => (params['direction'] === undefined ? 'pane.focus' : 'pane.focus_direction')
  },
  { path: ['pane', 'layout'], method: 'pane.layout', id: 'cli:pane:layout', paneTarget: { param: 'pane_id', current: 'lenient' } },
  { path: ['pane', 'process-info'], method: 'pane.process_info', id: 'cli:pane:process_info', paneTarget: { param: 'pane_id', current: 'lenient' } },
  { path: ['pane', 'edges'], method: 'pane.edges', id: 'cli:pane:edges', paneTarget: { param: 'pane_id', current: 'lenient' } },
  {
    path: ['pane', 'neighbor'], method: 'pane.neighbor', id: 'cli:pane:neighbor', paneTarget: { param: 'pane_id', current: 'focused' },
    flags: { '--direction': { param: 'direction', kind: 'string', choices: DIRECTIONS4 } },
    finish: requireFlag('direction')
  },
  {
    path: ['pane', 'resize'], method: 'pane.resize', id: 'cli:pane:resize', paneTarget: { param: 'pane_id', current: 'focused' },
    flags: { '--direction': { param: 'direction', kind: 'string', choices: DIRECTIONS4 }, '--amount': { param: 'amount', kind: 'number' } },
    finish: requireFlag('direction')
  },
  {
    path: ['pane', 'swap'], method: 'pane.swap', id: 'cli:pane:swap', paneTarget: { param: 'pane_id', current: 'focused' },
    flags: {
      '--direction': { param: 'direction', kind: 'string', choices: DIRECTIONS4 },
      '--source-pane': { param: 'source_pane_id', kind: 'string', map: (value) => value.trim() },
      '--target-pane': { param: 'target_pane_id', kind: 'string', map: (value) => value.trim() }
    },
    // herdr's `swap`: a direction (with an optional pane), or both named panes.
    finish: (params) => {
      const directional = params['direction'] !== undefined
      const explicit = params['source_pane_id'] !== undefined || params['target_pane_id'] !== undefined
      const named = params['source_pane_id'] !== undefined && params['target_pane_id'] !== undefined && params['pane_id'] === undefined
      if (!((directional && !explicit) || (!directional && named))) throw new UsageError('provide a direction or both source and target panes')
      return params
    }
  },
  {
    path: ['pane', 'move'], method: 'pane.move', id: 'cli:pane:move',
    positionals: [{ param: 'pane_id', kind: 'pane' }],
    flags: {
      '--tab': { param: '__tab', kind: 'string', map: (value) => value.trim() },
      '--split': { param: '__split', kind: 'string', choices: ['right', 'down'] },
      '--target-pane': { param: '__target_pane', kind: 'string', map: (value) => value.trim() },
      '--ratio': { param: '__ratio', kind: 'number' },
      '--new-tab': { param: '__new_tab', kind: 'bool', value: true },
      '--new-workspace': { param: '__new_workspace', kind: 'bool', value: true },
      '--workspace': { param: '__workspace', kind: 'string', map: (value) => value.trim() },
      '--label': { param: '__label', kind: 'string' },
      '--tab-label': { param: '__tab_label', kind: 'string' },
      '--focus': { param: 'focus', kind: 'bool', value: true },
      '--no-focus': { param: 'focus', kind: 'bool', value: false }
    },
    defaults: { focus: true },
    // herdr's `move_pane`: exactly one of --tab / --new-tab / --new-workspace.
    finish: (params) => {
      const { __tab, __split, __target_pane, __ratio, __new_tab, __new_workspace, __workspace, __label, __tab_label, ...rest } = params
      const chosen = [__tab !== undefined, __new_tab === true, __new_workspace === true].filter(Boolean).length
      if (chosen !== 1) throw new UsageError('pane move needs exactly one of --tab <tab_id>, --new-tab or --new-workspace')
      const pick = (entries: Record<string, unknown>) => Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined))
      let destination: Record<string, unknown>
      if (__tab !== undefined) {
        if (__split === undefined) throw new UsageError('missing required --split')
        destination = pick({ type: 'tab', tab_id: __tab, target_pane_id: __target_pane, split: __split, ratio: __ratio })
      } else if (__new_tab === true) {
        destination = pick({ type: 'new_tab', workspace_id: __workspace, label: __label })
      } else {
        destination = pick({ type: 'new_workspace', label: __label, tab_label: __tab_label })
      }
      return { pane_id: rest['pane_id'], destination, focus: rest['focus'] }
    }
  },
  { path: ['pane', 'close'], method: 'pane.close', positionals: [{ param: 'pane_id', kind: 'pane' }] },
  {
    path: ['pane', 'zoom'], method: 'pane.zoom', id: 'cli:pane:zoom',
    positionals: [{ param: 'pane_id', kind: 'pane', optional: true }], paneTarget: { param: 'pane_id' },
    flags: { '--toggle': { param: 'mode', kind: 'bool', value: 'toggle' }, '--on': { param: 'mode', kind: 'bool', value: 'on' }, '--off': { param: 'mode', kind: 'bool', value: 'off' } },
    defaults: { mode: 'toggle' }
  },
  {
    path: ['pane', 'rename'], method: 'pane.rename', id: 'cli:pane:rename',
    positionals: [{ param: 'pane_id', kind: 'pane' }, { param: 'label', kind: 'text', optional: true }],
    flags: { '--clear': { param: '__clear', kind: 'bool', value: true } },
    finish: ({ __clear, ...params }) => (__clear === true ? { pane_id: params['pane_id'] } : params)
  },
  {
    path: ['pane', 'input'], method: 'pane.input.set', id: 'cli:pane:input:set',
    positionals: [{ param: 'pane_id', kind: 'pane', optional: true }], paneTarget: { param: 'pane_id' },
    flags: { '--right-click': { param: 'right_click', kind: 'string', choices: ['herdr', 'pane'] } }
  },
  {
    path: ['pane', 'split'], method: 'pane.split', id: 'cli:pane:split',
    positionals: [{ param: 'target_pane_id', kind: 'pane', optional: true }],
    paneTarget: { param: 'target_pane_id', defaultCaller: true },
    flags: {
      '--direction': { param: 'direction', kind: 'string', choices: ['right', 'down'] },
      '--ratio': { param: 'ratio', kind: 'number' },
      '--cwd': { param: 'cwd', kind: 'string' },
      '--env': { param: 'env', kind: 'env' },
      '--right-click': { param: 'right_click', kind: 'string', choices: ['herdr', 'pane'] },
      '--focus': { param: 'focus', kind: 'bool', value: true },
      '--no-focus': { param: 'focus', kind: 'bool', value: false }
    },
    defaults: { focus: false, right_click: 'herdr' }
  },
  {
    path: ['pane', 'read'], method: 'pane.read', id: 'cli:pane:read',
    positionals: [{ param: 'pane_id', kind: 'pane' }],
    flags: {
      '--source': { param: 'source', kind: 'string', choices: ['visible', 'recent', 'recent-unwrapped', 'detection'], map: kebabToSnake },
      '--lines': { param: 'lines', kind: 'number' },
      '--format': { param: 'format', kind: 'string', choices: ['text', 'ansi'] },
      '--ansi': { param: 'format', kind: 'bool', value: 'ansi' },
      '--raw': { param: 'strip_ansi', kind: 'bool', value: false }
    },
    defaults: { source: 'recent', format: 'text', strip_ansi: true }
  },
  { path: ['pane', 'send-text'], method: 'pane.send_text', positionals: [{ param: 'pane_id', kind: 'pane' }, { param: 'text', kind: 'text' }] },
  { path: ['pane', 'send-keys'], method: 'pane.send_keys', positionals: [{ param: 'pane_id', kind: 'pane' }, { param: 'keys', kind: 'keys' }] },
  {
    path: ['pane', 'run'], method: 'pane.send_input', positionals: [{ param: 'pane_id', kind: 'pane' }, { param: 'text', kind: 'text' }],
    defaults: { keys: ['Enter'] }
  },

  {
    path: ['pane', 'wait-output'], method: 'pane.wait_for_output', id: 'cli:pane:wait-output', waits: true,
    positionals: [{ param: 'pane_id', kind: 'pane' }],
    flags: {
      '--match': { param: 'match', kind: 'string', map: (value) => ({ type: 'substring', value }) },
      '--regex': { param: 'match', kind: 'string', map: (value) => ({ type: 'regex', value }) },
      '--source': { param: 'source', kind: 'string', choices: ['visible', 'recent', 'recent-unwrapped'], map: kebabToSnake },
      '--lines': { param: 'lines', kind: 'number' },
      '--timeout': { param: 'timeout_ms', kind: 'number' },
      '--raw': { param: 'strip_ansi', kind: 'bool', value: false }
    },
    defaults: { source: 'recent', strip_ansi: true },
    finish: (params) => {
      if (params['match'] === undefined) throw new UsageError('pane wait-output needs --match <text> or --regex <pattern>')
      return params
    }
  },

  // ---- agents
  {
    path: ['agent', 'wait'], method: 'agent.wait', waits: true,
    positionals: [{ param: 'target', kind: 'string' }],
    flags: {
      '--until': { param: 'until', kind: 'list', choices: ['idle', 'working', 'blocked', 'done', 'unknown'] },
      '--timeout': { param: 'timeout_ms', kind: 'number' }
    }
  },

  // ---- server
  { path: ['server', 'stop'], method: 'server.stop' },
  { path: ['server', 'reload-config'], method: 'server.reload_config' }
]

export class UsageError extends Error {}

function requireFlag(param: string): (params: Record<string, unknown>) => Record<string, unknown> {
  return (params) => {
    if (params[param] === undefined) throw new UsageError(`missing required --${param}`)
    return params
  }
}

/** The command `argv` names, and the words that named it. */
export function findHerdrCommand(argv: readonly string[]): HerdrCommand | null {
  let best: HerdrCommand | null = null
  for (const command of HERDR_COMMANDS) {
    if (command.path.every((word, index) => argv[index] === word) && (best === null || command.path.length > best.path.length)) best = command
  }
  return best
}

/** herdr's `normalize_pane_id`: a public id stays as it is; anything else is passed through. */
function paneArg(value: string): string {
  return value.trim()
}

export function buildHerdrRequest(
  command: HerdrCommand,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): { id: string; method: string; params: Record<string, unknown> } {
  const params: Record<string, unknown> = { ...(command.defaults ?? {}) }
  const positionals: string[] = []
  let explicitPane: string | undefined
  let current = false
  // `--current` and `--pane` are herdr's: the later one on the line wins.
  let order = 0
  let currentAt = -1
  let paneAt = -1

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string
    if (arg === '--') {
      positionals.push(...args.slice(i + 1))
      break
    }
    const [name, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined]
    // herdr's output is JSON already; `--json` (which herdr-file-viewer passes to
    // `pane list`) asks for what every command prints anyway.
    if (name === '--json') continue
    if (command.paneTarget !== undefined && name === '--current') {
      current = true
      currentAt = order++
      continue
    }
    if (command.paneTarget !== undefined && name === '--pane') {
      const value = inline ?? args[++i]
      if (value === undefined) throw new UsageError('--pane requires a value')
      explicitPane = paneArg(value)
      paneAt = order++
      continue
    }
    const flag = command.flags?.[name]
    if (flag === undefined) {
      // A word after a text positional began is part of the text (`pane run p ls -la`).
      if (name.startsWith('--') && !lastPositionalTakesRest(command, positionals.length)) throw new UsageError(`unknown option: ${name}`)
      positionals.push(arg)
      continue
    }
    if (flag.kind === 'bool') {
      params[flag.param] = flag.value ?? true
      continue
    }
    const raw = inline ?? args[++i]
    if (raw === undefined) throw new UsageError(`${name} requires a value`)
    if (flag.choices !== undefined && !flag.choices.includes(raw)) throw new UsageError(`invalid ${name}: ${raw} (expected ${flag.choices.join('|')})`)
    switch (flag.kind) {
      case 'number': {
        const value = Number(raw)
        if (!Number.isFinite(value)) throw new UsageError(`invalid ${name}: ${raw}`)
        params[flag.param] = value
        break
      }
      case 'list':
        params[flag.param] = [...((params[flag.param] as unknown[] | undefined) ?? []), flag.map === undefined ? raw : flag.map(raw)]
        break
      case 'env': {
        const eq = raw.indexOf('=')
        if (eq <= 0) throw new UsageError(`invalid ${name}: ${raw} (expected KEY=VALUE)`)
        params[flag.param] = { ...((params[flag.param] as Record<string, string> | undefined) ?? {}), [raw.slice(0, eq)]: raw.slice(eq + 1) }
        break
      }
      default:
        params[flag.param] = flag.map === undefined ? raw : flag.map(raw)
    }
  }

  // Positionals, in order; `text` joins the rest with spaces, `keys` keeps them as a list.
  const specs = command.positionals ?? []
  let index = 0
  for (const spec of specs) {
    if (spec.kind === 'text' || spec.kind === 'keys') {
      const rest = positionals.slice(index)
      index = positionals.length
      if (rest.length === 0 && spec.optional !== true) throw new UsageError(`missing <${spec.param}>`)
      if (rest.length > 0) params[spec.param] = spec.kind === 'keys' ? rest : rest.join(' ')
      continue
    }
    const value = positionals[index]
    if (value === undefined) {
      if (spec.optional === true || (spec.kind === 'pane' && command.paneTarget !== undefined)) continue
      throw new UsageError(`missing <${spec.param}>`)
    }
    index++
    params[spec.param] = spec.kind === 'pane' ? paneArg(value) : value
    if (spec.kind === 'pane' && command.paneTarget !== undefined) paneAt = Math.max(paneAt, order++)
  }
  if (index < positionals.length) throw new UsageError(`unexpected argument: ${positionals[index]}`)

  if (command.paneTarget !== undefined) {
    const { param, defaultCaller } = command.paneTarget
    const caller = env['HERDR_PANE_ID']
    const mode = command.paneTarget.current ?? 'caller'
    if (current && currentAt > paneAt) {
      const hasCaller = caller !== undefined && caller.length > 0
      if (mode === 'caller' && !hasCaller) throw new UsageError('--current requires HERDR_PANE_ID')
      if (mode === 'focused' || !hasCaller) delete params[param]
      else params[param] = caller
    } else if (explicitPane !== undefined && paneAt >= currentAt) {
      params[param] = explicitPane
    } else if (params[param] === undefined && defaultCaller === true && caller !== undefined && caller.length > 0) {
      params[param] = caller
    }
  }

  const finished = command.finish === undefined ? params : command.finish(params)
  return { id: command.id ?? 'cli:request', method: command.methodFor?.(finished) ?? command.method, params: finished }
}

function lastPositionalTakesRest(command: HerdrCommand, seen: number): boolean {
  const specs = command.positionals ?? []
  const restAt = specs.findIndex((spec) => spec.kind === 'text' || spec.kind === 'keys')
  return restAt !== -1 && seen >= restAt
}

/** Where herdr's socket is: `HERDR_SOCKET_PATH` inside a pane, else this data root's. */
export function herdrSocket(env: NodeJS.ProcessEnv = process.env, dataRoot?: string): string {
  const fromEnv = env['HERDR_SOCKET_PATH']
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv
  return herdrSocketPath(resolveDaemonPaths(dataRoot === undefined ? { env } : { dataRoot, env }))
}

export async function sendHerdrRequest(socketPath: string, request: unknown, timeoutMs: number | null = 30_000): Promise<unknown> {
  return await new Promise((resolve, reject) => {
    const socket = connect(socketPath)
    let buffer = ''
    const timer = timeoutMs === null ? undefined : setTimeout(() => {
      socket.destroy()
      reject(new Error(`no response from ${socketPath} within ${timeoutMs} ms`))
    }, timeoutMs)
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`))
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      const newline = buffer.indexOf('\n')
      if (newline === -1) return
      clearTimeout(timer)
      socket.end()
      try {
        resolve(JSON.parse(buffer.slice(0, newline)))
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
    socket.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

/**
 * Run a herdr CLI command. Returns the exit code, or null when `argv` is not one.
 *
 * A server that is not running is reported in herdr's error shape, so a tool that
 * parses stderr (`{"error":{"message":…}}`) reads a message rather than a stack.
 */
export async function runHerdrCli(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, dataRoot?: string): Promise<number | null> {
  const command = findHerdrCommand(argv)
  if (command === null) return null
  let request
  try {
    request = buildHerdrRequest(command, argv.slice(command.path.length), env)
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    process.stderr.write(`${error.message}\n`)
    return 2
  }
  let response: unknown
  try {
    response = await sendHerdrRequest(herdrSocket(env, dataRoot), request, command.waits === true ? null : 30_000)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    const message = code === 'ENOENT' || code === 'ECONNREFUSED' ? 'herdr server is not running' : error instanceof Error ? error.message : String(error)
    process.stderr.write(`${JSON.stringify({ id: request.id, error: { code: 'server_not_running', message } })}\n`)
    return 1
  }
  const hasError = typeof response === 'object' && response !== null && 'error' in response
  ;(hasError ? process.stderr : process.stdout).write(`${JSON.stringify(response)}\n`)
  return hasError ? 1 : 0
}
