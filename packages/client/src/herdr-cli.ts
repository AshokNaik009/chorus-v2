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
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { herdrSocketPath, resolveDaemonPaths } from '@leap-chorus/daemon'
import * as local from './herdr-cli-local.js'

type FlagKind = 'string' | 'number' | 'bool' | 'env' | 'list' | 'map' | 'pane' | 'workspace' | 'tab'
interface Flag {
  readonly param: string
  readonly kind: FlagKind
  /** For `map` flags: the entry one occurrence adds (`--token K=V` → `["K", "V"]`). */
  readonly entry?: (value: string) => readonly [string, unknown]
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
  /** Arguments after `--` go here as a list (`-- RESUME_COMMAND...`, agent args). */
  readonly rest?: string
  /**
   * How the answer is printed (herdr's `Output`): `json`, the envelope (default);
   * `quiet`, nothing on success; `read`, the read text alone.
   */
  readonly output?: 'json' | 'quiet' | 'read'
  /** A command whose CLI does more than one request (`agent start`, `agent explain`). */
  readonly run?: (request: HerdrRequest, send: (request: HerdrRequest) => Promise<unknown>) => Promise<{ response: unknown; text?: string }>
  /**
   * A command herdr runs without a request table entry (`status`, `api schema`,
   * `session list`, `terminal attach`, ...): it gets the words after its path and does
   * the whole job. `flags` / `positionals` then only describe it for `completion`. A null
   * answer means the words are our older verb of the same name (`plugin list <id>`), and
   * the caller runs that instead.
   */
  readonly local?: (args: readonly string[], context: HerdrCliContext) => Promise<number | null>
}

/** What a `local` command gets besides its words. */
export interface HerdrCliContext {
  readonly env: NodeJS.ProcessEnv
  readonly dataRoot: string | undefined
  /** The herdr socket this invocation talks to. */
  readonly socket: string
  /** Launch the TUI against a data root (`session attach`); absent where there is no TUI. */
  readonly launch?: (dataRoot: string) => Promise<number>
}

export interface HerdrRequest { id: string; method: string; params: Record<string, unknown> }

const DIRECTIONS4 = ['left', 'right', 'up', 'down'] as const
const STATUSES = ['idle', 'working', 'blocked', 'done', 'unknown'] as const
const kebabToSnake = (value: string): string => value.replace(/-/gu, '_')

/** herdr's `parse_token_assignment`. */
function tokenEntry(raw: string): readonly [string, unknown] {
  const eq = raw.indexOf('=')
  if (eq === -1) throw new UsageError('token must use NAME=VALUE')
  if (eq === 0) throw new UsageError('token name must not be empty')
  return [raw.slice(0, eq), raw.slice(eq + 1)]
}
/** herdr's `state_label` binding: `STATUS=TEXT`, the status lower-cased. */
function stateLabelEntry(raw: string): readonly [string, unknown] {
  const eq = raw.indexOf('=')
  if (eq === -1) throw new UsageError('expected --state-label STATUS=TEXT')
  const status = raw.slice(0, eq).trim().toLowerCase()
  if (!(STATUSES as readonly string[]).includes(status)) throw new UsageError(`unknown state label: ${status}`)
  return [status, raw.slice(eq + 1)]
}
/** herdr's `source`: trimmed, and required non-empty. */
function requireSource(params: Record<string, unknown>): Record<string, unknown> {
  const source = typeof params['source'] === 'string' ? params['source'].trim() : ''
  if (source.length === 0) throw new UsageError('missing required --source')
  return { ...params, source }
}
const TOKEN_FLAGS: Readonly<Record<string, Flag>> = {
  '--token': { param: 'tokens', kind: 'map', entry: tokenEntry },
  '--clear-token': { param: 'tokens', kind: 'map', entry: (name) => [name, null] }
}
/** herdr's `normalize_path_arg`: `~` expanded, relative paths made absolute here. */
function absolutePathArg(value: string): string {
  const home = process.env['HOME'] ?? homedir()
  const expanded = value === '~' ? home : value.startsWith('~/') ? join(home, value.slice(2)) : value
  return isAbsolute(expanded) ? expanded : join(process.cwd(), expanded)
}

const WORKTREE_SOURCE_FLAGS: Readonly<Record<string, Flag>> = {
  '--workspace': { param: 'workspace_id', kind: 'string' },
  '--cwd': { param: 'cwd', kind: 'string', map: absolutePathArg },
  '--trust-repository': { param: 'trust_repository', kind: 'bool', value: true }
}
const FOCUS_FLAGS: Readonly<Record<string, Flag>> = {
  '--focus': { param: 'focus', kind: 'bool', value: true },
  '--no-focus': { param: 'focus', kind: 'bool', value: false }
}

function worktreeSource(params: Record<string, unknown>): Record<string, unknown> {
  if (params['workspace_id'] !== undefined && params['cwd'] !== undefined) throw new UsageError('--workspace and --cwd cannot be used together')
  return params
}

const INTEGRATION_TARGETS = [
  'pi', 'omp', 'claude', 'codex', 'copilot', 'devin', 'droid', 'kimi', 'opencode', 'kilo', 'hermes',
  'qodercli', 'qwen', 'cursor', 'mastracode', 'antigravity-cli', 'grok'
]

function integrationTarget(params: Record<string, unknown>): Record<string, unknown> {
  const target = String(params['target'])
  if (target === 'letta') throw new UsageError('the letta integration is not available in this host')
  if (!INTEGRATION_TARGETS.includes(target) && target !== 'antigravity_cli') {
    throw new UsageError(`unknown integration target: ${target}\ncurrently supported: ${INTEGRATION_TARGETS.join(', ')}`)
  }
  return { ...params, target: target === 'antigravity-cli' ? 'antigravity_cli' : target }
}

const REPORT_FLAGS: Readonly<Record<string, Flag>> = {
  '--source': { param: 'source', kind: 'string' },
  '--agent': { param: 'agent', kind: 'string' },
  '--seq': { param: 'seq', kind: 'number' },
  '--agent-session-id': { param: 'agent_session_id', kind: 'string' },
  '--agent-session-path': { param: 'agent_session_path', kind: 'string' }
}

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
    path: ['workspace', 'report-metadata'], method: 'workspace.report_metadata', output: 'quiet',
    positionals: [{ param: 'workspace_id', kind: 'workspace' }],
    flags: { ...TOKEN_FLAGS, '--source': { param: 'source', kind: 'string' }, '--seq': { param: 'seq', kind: 'number' }, '--ttl-ms': { param: 'ttl_ms', kind: 'number' } },
    finish: (raw) => {
      const params = requireSource(raw)
      if (params['tokens'] === undefined) throw new UsageError('missing token to set or clear')
      return params
    }
  },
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
  { path: ['pane', 'list'], method: 'pane.list', id: 'cli:pane:list', flags: { '--workspace': { param: 'workspace_id', kind: 'workspace' } } },
  { path: ['pane', 'current'], method: 'pane.current', id: 'cli:pane:current', paneTarget: { param: 'caller_pane_id', defaultCaller: true } },
  { path: ['pane', 'get'], method: 'pane.get', id: 'cli:pane:get', positionals: [{ param: 'pane_id', kind: 'pane' }] },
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
  { path: ['pane', 'close'], method: 'pane.close', id: 'cli:pane:close', positionals: [{ param: 'pane_id', kind: 'pane' }] },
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
    path: ['pane', 'read'], method: 'pane.read', id: 'cli:pane:read', output: 'read',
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
  // herdr's `Output::Quiet`: nothing on success.
  { path: ['pane', 'send-text'], method: 'pane.send_text', output: 'quiet', positionals: [{ param: 'pane_id', kind: 'pane' }, { param: 'text', kind: 'text' }] },
  { path: ['pane', 'send-keys'], method: 'pane.send_keys', output: 'quiet', positionals: [{ param: 'pane_id', kind: 'pane' }, { param: 'keys', kind: 'keys' }] },
  {
    path: ['pane', 'run'], method: 'pane.send_input', output: 'quiet', positionals: [{ param: 'pane_id', kind: 'pane' }, { param: 'text', kind: 'text' }],
    defaults: { keys: ['Enter'] }
  },

  {
    path: ['pane', 'report-agent'], method: 'pane.report_agent', output: 'quiet', rest: 'resume_argv',
    positionals: [{ param: 'pane_id', kind: 'pane' }],
    flags: { ...REPORT_FLAGS, '--state': { param: 'state', kind: 'string', choices: ['idle', 'working', 'blocked', 'unknown'] }, '--message': { param: 'message', kind: 'string' } },
    finish: (params) => {
      if (params['agent'] === undefined) throw new UsageError('missing required --agent')
      if (params['state'] === undefined) throw new UsageError('missing required --state')
      return requireSource(params)
    }
  },
  {
    path: ['pane', 'report-agent-session'], method: 'pane.report_agent_session', output: 'quiet', rest: 'resume_argv',
    positionals: [{ param: 'pane_id', kind: 'pane' }],
    flags: { ...REPORT_FLAGS, '--session-start-source': { param: 'session_start_source', kind: 'string' } },
    finish: (params) => {
      if (params['agent'] === undefined) throw new UsageError('missing required --agent')
      return requireSource(params)
    }
  },
  {
    path: ['pane', 'release-agent'], method: 'pane.release_agent', output: 'quiet',
    positionals: [{ param: 'pane_id', kind: 'pane' }],
    flags: { '--source': REPORT_FLAGS['--source'] as Flag, '--agent': REPORT_FLAGS['--agent'] as Flag, '--seq': REPORT_FLAGS['--seq'] as Flag },
    finish: (params) => {
      if (params['agent'] === undefined) throw new UsageError('missing required --agent')
      return requireSource(params)
    }
  },
  {
    path: ['pane', 'report-metadata'], method: 'pane.report_metadata', output: 'quiet',
    positionals: [{ param: 'pane_id', kind: 'pane' }],
    flags: {
      ...TOKEN_FLAGS,
      '--source': { param: 'source', kind: 'string' },
      '--agent': { param: 'agent', kind: 'string' },
      '--applies-to-source': { param: 'applies_to_source', kind: 'string' },
      '--title': { param: 'title', kind: 'string' },
      '--clear-title': { param: 'clear_title', kind: 'bool', value: true },
      '--display-agent': { param: 'display_agent', kind: 'string' },
      '--clear-display-agent': { param: 'clear_display_agent', kind: 'bool', value: true },
      '--state-label': { param: 'state_labels', kind: 'map', entry: stateLabelEntry },
      '--clear-state-labels': { param: 'clear_state_labels', kind: 'bool', value: true },
      '--seq': { param: 'seq', kind: 'number' },
      '--ttl-ms': { param: 'ttl_ms', kind: 'number' }
    },
    defaults: { clear_title: false, clear_display_agent: false, clear_state_labels: false },
    // herdr's `metadata`: a set and a clear of one field conflict; something must change.
    finish: (raw) => {
      const params = requireSource(raw)
      if (typeof params['applies_to_source'] === 'string' && params['applies_to_source'].trim().length === 0) throw new UsageError('missing value for --applies-to-source')
      for (const [set, clear, flag] of [['title', 'clear_title', 'title'], ['display_agent', 'clear_display_agent', 'display-agent'], ['state_labels', 'clear_state_labels', 'state-label']] as const) {
        if (params[set] !== undefined && params[clear] === true) throw new UsageError(`--${flag} cannot be used with --clear-${flag === 'state-label' ? 'state-labels' : flag}`)
      }
      const nothing = params['title'] === undefined && params['display_agent'] === undefined && params['state_labels'] === undefined &&
        params['tokens'] === undefined && params['clear_title'] !== true && params['clear_display_agent'] !== true && params['clear_state_labels'] !== true
      if (nothing) throw new UsageError('missing metadata field to set or clear')
      return params
    }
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

  // ---- agents (herdr's `src/cli/agent.rs`)
  { path: ['agent', 'list'], method: 'agent.list', id: 'cli:agent:list' },
  { path: ['agent', 'get'], method: 'agent.get', id: 'cli:agent:get', positionals: [{ param: 'target', kind: 'string' }] },
  { path: ['agent', 'focus'], method: 'agent.focus', id: 'cli:agent:focus', positionals: [{ param: 'target', kind: 'string' }] },
  {
    path: ['agent', 'read'], method: 'agent.read', id: 'cli:agent:read', output: 'read',
    positionals: [{ param: 'target', kind: 'string' }],
    flags: {
      '--source': { param: 'source', kind: 'string', choices: ['visible', 'recent', 'recent-unwrapped', 'detection'], map: kebabToSnake },
      '--lines': { param: 'lines', kind: 'number' },
      '--format': { param: 'format', kind: 'string', choices: ['text', 'ansi'] },
      '--ansi': { param: 'format', kind: 'bool', value: 'ansi' }
    },
    defaults: { source: 'recent', format: 'text' },
    finish: (params) => ({ ...params, strip_ansi: params['format'] !== 'ansi' })
  },
  { path: ['agent', 'send-keys'], method: 'agent.send_keys', id: 'cli:agent:send-keys', positionals: [{ param: 'target', kind: 'string' }, { param: 'keys', kind: 'keys' }] },
  {
    path: ['agent', 'rename'], method: 'agent.rename', id: 'cli:agent:rename',
    positionals: [{ param: 'target', kind: 'string' }, { param: 'name', kind: 'string', optional: true }],
    flags: { '--clear': { param: '__clear', kind: 'bool', value: true } },
    finish: ({ __clear, ...params }) => {
      if ((__clear === true) === (params['name'] !== undefined)) throw new UsageError('usage: herdr agent rename <TARGET> <NAME>|--clear')
      return params
    }
  },
  {
    path: ['agent', 'prompt'], method: 'agent.prompt', id: 'cli:agent:prompt', waits: true,
    positionals: [{ param: 'target', kind: 'string' }, { param: 'text', kind: 'text' }],
    flags: {
      '--wait': { param: '__wait', kind: 'bool', value: true },
      '--until': { param: '__until', kind: 'list', choices: STATUSES },
      '--timeout': { param: '__timeout', kind: 'number' }
    },
    // herdr: `--until` and `--timeout` require `--wait`.
    finish: ({ __wait, __until, __timeout, ...params }) => {
      if (__wait !== true) {
        if (__until !== undefined || __timeout !== undefined) throw new UsageError('--until and --timeout require --wait')
        return params
      }
      return { ...params, wait: { ...(__until === undefined ? {} : { until: __until }), ...(__timeout === undefined ? {} : { timeout_ms: __timeout }) } }
    }
  },
  {
    path: ['agent', 'start'], method: 'agent.start', id: 'cli:agent:start', waits: true, rest: 'args',
    positionals: [{ param: 'name', kind: 'string' }],
    flags: { '--kind': { param: 'kind', kind: 'string' }, '--pane': { param: 'pane_id', kind: 'string', map: (value) => value.trim() }, '--timeout': { param: 'timeout_ms', kind: 'number' } },
    finish: (params) => {
      if (params['kind'] === undefined) throw new UsageError('missing required --kind')
      if (params['pane_id'] === undefined) throw new UsageError('missing required --pane')
      if (Array.isArray(params['args']) && params['args'].length === 0) delete params['args']
      return params
    },
    run: agentStartFlow
  },
  {
    path: ['agent', 'explain'], method: 'agent.explain', id: 'cli:agent:explain',
    positionals: [{ param: 'target', kind: 'string', optional: true }],
    flags: {
      '--json': { param: '__json', kind: 'bool', value: true },
      '--format': { param: '__json', kind: 'string', choices: ['text', 'json'], map: (value) => value === 'json' },
      '--verbose': { param: '__verbose', kind: 'bool', value: true },
      '-v': { param: '__verbose', kind: 'bool', value: true },
      '--file': { param: '__file', kind: 'string' },
      '--agent': { param: '__agent', kind: 'string' }
    },
    finish: (params) => {
      if (params['__file'] !== undefined) throw new UsageError('agent explain --file is not supported yet; explain a live target instead')
      if (params['__agent'] !== undefined) throw new UsageError('--agent is only valid with --file')
      if (params['target'] === undefined) throw new UsageError('usage: herdr agent explain <target> [--json]')
      return params
    },
    run: agentExplainFlow
  },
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
  { path: ['server', 'reload-config'], method: 'server.reload_config' },
  {
    path: ['server', 'agent-manifests'], method: 'server.agent_manifests', id: 'cli:server:agent-manifests',
    flags: { '--json': { param: '__json', kind: 'bool', value: true } },
    run: agentManifestsFlow
  },
  { path: ['server', 'reload-agent-manifests'], method: 'server.reload_agent_manifests', id: 'cli:server:reload-agent-manifests' },

  // ---- notifications (herdr's `src/cli/notification_bindings.rs`)
  {
    path: ['notification', 'show'], method: 'notification.show', id: 'cli:notification:show',
    positionals: [{ param: 'title', kind: 'string' }],
    flags: {
      '--body': { param: 'body', kind: 'string' },
      '--position': { param: 'position', kind: 'string', choices: ['top-left', 'top-right', 'bottom-left', 'bottom-right'] },
      '--sound': { param: 'sound', kind: 'string', choices: ['none', 'done', 'request'] }
    },
    // `none` is the server's default, so herdr leaves it out.
    finish: (params) => {
      if (params['sound'] === 'none') delete params['sound']
      return params
    }
  },

  // ---- worktrees (herdr's `src/cli/worktree_bindings.rs`)
  {
    path: ['worktree', 'list'], method: 'worktree.list', id: 'cli:worktree:list',
    flags: { ...WORKTREE_SOURCE_FLAGS },
    finish: worktreeSource
  },
  {
    path: ['worktree', 'create'], method: 'worktree.create', id: 'cli:worktree:create',
    defaults: { focus: false },
    flags: {
      ...WORKTREE_SOURCE_FLAGS, ...FOCUS_FLAGS,
      '--branch': { param: 'branch', kind: 'string' },
      '--base': { param: 'base', kind: 'string' },
      '--path': { param: 'path', kind: 'string', map: absolutePathArg },
      '--label': { param: 'label', kind: 'string' }
    },
    finish: worktreeSource
  },
  {
    path: ['worktree', 'open'], method: 'worktree.open', id: 'cli:worktree:open',
    defaults: { focus: false },
    flags: {
      ...WORKTREE_SOURCE_FLAGS, ...FOCUS_FLAGS,
      '--path': { param: 'path', kind: 'string', map: absolutePathArg },
      '--branch': { param: 'branch', kind: 'string' },
      '--label': { param: 'label', kind: 'string' }
    },
    finish: (params) => {
      if ((params['path'] === undefined) === (params['branch'] === undefined)) throw new UsageError('worktree open requires exactly one of --path or --branch')
      return worktreeSource(params)
    }
  },
  {
    path: ['worktree', 'remove'], method: 'worktree.remove', id: 'cli:worktree:remove',
    defaults: { force: false },
    flags: {
      '--workspace': { param: 'workspace_id', kind: 'string' },
      '--force': { param: 'force', kind: 'bool', value: true },
      '--trust-repository': { param: 'trust_repository', kind: 'bool', value: true }
    },
    finish: (params) => {
      if (params['workspace_id'] === undefined) throw new UsageError('missing required --workspace')
      return params
    }
  },

  // ---- integrations (herdr's `src/cli/integration.rs`; ours ask the server, which
  // installs them, so the answer is the server's messages)
  {
    path: ['integration', 'install'], method: 'integration.install', id: 'cli:integration:install',
    positionals: [{ param: 'target', kind: 'string' }], finish: integrationTarget, run: integrationMessagesFlow
  },
  {
    path: ['integration', 'uninstall'], method: 'integration.uninstall', id: 'cli:integration:uninstall',
    positionals: [{ param: 'target', kind: 'string' }], finish: integrationTarget, run: integrationMessagesFlow
  },
  {
    path: ['integration', 'status'], method: 'integration.list', id: 'cli:integration:status',
    flags: { '--outdated-only': { param: '__outdated', kind: 'bool', value: true } },
    run: integrationStatusFlow
  },

  // ---- plugins (herdr's `src/cli/plugin.rs`). `plugin list`, `plugin action invoke`
  // and `plugin pane open` stay ours (`plugin-cli.ts`) for now: they answer offline
  // and drive the shim, and their herdr-shaped rows are the next item.
  {
    path: ['plugin', 'link'], method: 'plugin.link', id: 'cli:plugin',
    positionals: [{ param: 'path', kind: 'string' }],
    defaults: { enabled: true },
    flags: {
      '--disabled': { param: 'enabled', kind: 'bool', value: false },
      '--enabled': { param: 'enabled', kind: 'bool', value: true }
    },
    // herdr's `current_dir().join(path)`: an absolute path stays as it is.
    finish: (params) => {
      const path = String(params['path'])
      return { ...params, path: isAbsolute(path) ? path : join(process.cwd(), path) }
    },
    // herdr's offline link: with no server, write the registry here.
    local: (args, context) => local.pluginLink(args, context)
  },
  { path: ['plugin', 'unlink'], method: 'plugin.unlink', id: 'cli:plugin', positionals: [{ param: 'plugin_id', kind: 'string' }] },
  { path: ['plugin', 'enable'], method: 'plugin.enable', id: 'cli:plugin', positionals: [{ param: 'plugin_id', kind: 'string' }] },
  { path: ['plugin', 'disable'], method: 'plugin.disable', id: 'cli:plugin', positionals: [{ param: 'plugin_id', kind: 'string' }] },
  { path: ['plugin', 'action', 'list'], method: 'plugin.action.list', id: 'cli:plugin', flags: { '--plugin': { param: 'plugin_id', kind: 'string' } } },
  {
    path: ['plugin', 'log', 'list'], method: 'plugin.log.list', id: 'cli:plugin',
    flags: { '--plugin': { param: 'plugin_id', kind: 'string' }, '--limit': { param: 'limit', kind: 'number' } }
  },
  { path: ['plugin', 'pane', 'focus'], method: 'plugin.pane.focus', id: 'cli:plugin', positionals: [{ param: 'pane_id', kind: 'string' }] },
  { path: ['plugin', 'pane', 'close'], method: 'plugin.pane.close', id: 'cli:plugin', positionals: [{ param: 'pane_id', kind: 'string' }] },
  // herdr's rows for these three. Each falls back to our older verb of the same name
  // (`plugin-cli.ts`) when the words are that verb's, and `plugin list` reads the
  // registry itself when no server answers, as herdr's does.
  {
    path: ['plugin', 'list'], method: 'plugin.list', id: 'cli:plugin',
    flags: { '--plugin': { param: 'plugin_id', kind: 'string' }, '--json': { param: '__json', kind: 'bool', value: true } },
    local: local.pluginList
  },
  {
    path: ['plugin', 'action', 'invoke'], method: 'plugin.action.invoke', id: 'cli:plugin',
    positionals: [{ param: 'action_id', kind: 'string' }], flags: { '--plugin': { param: 'plugin_id', kind: 'string' } },
    local: local.pluginActionInvoke
  },
  {
    path: ['plugin', 'pane', 'open'], method: 'plugin.pane.open', id: 'cli:plugin',
    flags: {
      '--plugin': { param: 'plugin_id', kind: 'string' },
      '--entrypoint': { param: 'entrypoint', kind: 'string' },
      '--placement': { param: 'placement', kind: 'string', choices: ['overlay', 'split', 'tab', 'zoomed'] },
      '--workspace': { param: 'workspace_id', kind: 'string' },
      '--target-pane': { param: 'target_pane_id', kind: 'string' },
      '--direction': { param: 'direction', kind: 'string', choices: ['right', 'down'] },
      '--cwd': { param: 'cwd', kind: 'string' },
      '--env': { param: 'env', kind: 'env' },
      ...FOCUS_FLAGS
    },
    local: local.pluginPaneOpen
  },
  // Local: herdr's `src/cli/plugin.rs` does these without a socket method.
  {
    path: ['plugin', 'install'], method: '', positionals: [{ param: 'source', kind: 'string' }],
    flags: { '--ref': { param: 'ref', kind: 'string' }, '--yes': { param: 'yes', kind: 'bool' } }, local: local.pluginInstall
  },
  { path: ['plugin', 'update'], method: '', positionals: [{ param: 'plugins', kind: 'keys', optional: true }], flags: { '--yes': { param: 'yes', kind: 'bool' } }, local: local.pluginUpdate },
  { path: ['plugin', 'uninstall'], method: '', positionals: [{ param: 'plugin', kind: 'string' }], local: local.pluginUninstall },
  { path: ['plugin', 'config-dir'], method: '', positionals: [{ param: 'plugin_id', kind: 'string' }], local: local.pluginConfigDir },

  // ---- launch and status (herdr's `src/cli/{status,api,completion}.rs`, `src/cli.rs`)
  { path: ['status'], method: '', flags: { '--json': { param: 'json', kind: 'bool' } }, local: (args, context) => local.status('full', args, context) },
  { path: ['status', 'server'], method: '', flags: { '--json': { param: 'json', kind: 'bool' } }, local: (args, context) => local.status('server', args, context) },
  { path: ['status', 'client'], method: '', flags: { '--json': { param: 'json', kind: 'bool' } }, local: (args, context) => local.status('client', args, context) },
  { path: ['api'], method: '', local: local.apiGroup },
  { path: ['api', 'schema'], method: '', flags: { '--json': { param: 'json', kind: 'bool' }, '--output': { param: 'output', kind: 'string' } }, local: local.apiSchema },
  { path: ['api', 'snapshot'], method: 'session.snapshot', id: 'cli:api:snapshot' },
  { path: ['completion'], method: '', positionals: [{ param: 'shell', kind: 'string' }], local: local.completion },
  { path: ['completions'], method: '', positionals: [{ param: 'shell', kind: 'string' }], local: local.completion },
  { path: ['channel'], method: '', local: local.channelGroup },
  { path: ['channel', 'show'], method: '', local: local.channelShow },
  { path: ['channel', 'set'], method: '', positionals: [{ param: 'channel', kind: 'string' }], local: local.channelSet },
  { path: ['update'], method: '', flags: { '--handoff': { param: 'handoff', kind: 'bool' } }, local: local.update },

  // ---- server: `herdr server` runs it in the foreground
  { path: ['server'], method: '', local: local.server },
  { path: ['server', 'update-agent-manifests'], method: '', flags: { '--json': { param: 'json', kind: 'bool' } }, local: local.updateAgentManifests },

  // ---- sessions (herdr's named sessions, over data roots)
  { path: ['session'], method: '', local: local.sessionGroup },
  { path: ['session', 'list'], method: '', flags: { '--json': { param: 'json', kind: 'bool' } }, local: local.sessionList },
  { path: ['session', 'attach'], method: '', positionals: [{ param: 'name', kind: 'string' }], local: local.sessionAttach },
  { path: ['session', 'stop'], method: '', positionals: [{ param: 'name', kind: 'string' }], flags: { '--json': { param: 'json', kind: 'bool' } }, local: local.sessionStop },
  { path: ['session', 'delete'], method: '', positionals: [{ param: 'name', kind: 'string' }], flags: { '--json': { param: 'json', kind: 'bool' } }, local: local.sessionDelete },

  // ---- direct terminal attach (herdr's `terminal …`, `agent attach`)
  { path: ['terminal'], method: '', local: local.terminalGroup },
  { path: ['terminal', 'attach'], method: '', positionals: [{ param: 'terminal_id', kind: 'string' }], flags: { '--takeover': { param: 'takeover', kind: 'bool' } }, local: local.terminalAttach },
  { path: ['terminal', 'session'], method: '', local: local.terminalSessionGroup },
  {
    path: ['terminal', 'session', 'control'], method: '', positionals: [{ param: 'target', kind: 'string' }],
    flags: { '--takeover': { param: 'takeover', kind: 'bool' }, '--cols': { param: 'cols', kind: 'number' }, '--rows': { param: 'rows', kind: 'number' } },
    local: (args, context) => local.terminalSession('control', args, context)
  },
  {
    path: ['terminal', 'session', 'observe'], method: '', positionals: [{ param: 'target', kind: 'string' }],
    flags: { '--cols': { param: 'cols', kind: 'number' }, '--rows': { param: 'rows', kind: 'number' } },
    local: (args, context) => local.terminalSession('observe', args, context)
  },
  { path: ['terminal', 'title', 'set'], method: 'client.window_title.set', id: 'cli:terminal:title:set', positionals: [{ param: 'title', kind: 'string' }] },
  { path: ['terminal', 'title', 'clear'], method: 'client.window_title.clear', id: 'cli:terminal:title:clear' },
  { path: ['agent', 'attach'], method: '', positionals: [{ param: 'target', kind: 'string' }], flags: { '--takeover': { param: 'takeover', kind: 'bool' } }, local: local.agentAttach }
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
): HerdrRequest {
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
      if (command.rest !== undefined) params[command.rest] = args.slice(i + 1)
      else positionals.push(...args.slice(i + 1))
      break
    }
    const [name, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined]
    // herdr's output is JSON already; `--json` (which herdr-file-viewer passes to
    // `pane list`) asks for what every command prints anyway.
    if (name === '--json' && command.flags?.['--json'] === undefined) continue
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
      case 'map': {
        const [key, value] = flag.entry === undefined ? [raw, raw] : flag.entry(raw)
        params[flag.param] = { ...((params[flag.param] as Record<string, unknown> | undefined) ?? {}), [key]: value }
        break
      }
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
export async function runHerdrCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  dataRoot?: string,
  hooks: { launch?: (dataRoot: string) => Promise<number> } = {}
): Promise<number | null> {
  const command = findHerdrCommand(argv)
  if (command === null) return null
  if (command.local !== undefined) {
    const context: HerdrCliContext = { env, dataRoot, socket: herdrSocket(env, dataRoot), ...(hooks.launch === undefined ? {} : { launch: hooks.launch }) }
    return await command.local(argv.slice(command.path.length), context)
  }
  let request
  try {
    request = buildHerdrRequest(command, argv.slice(command.path.length), env)
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    process.stderr.write(`${error.message}\n`)
    return 2
  }
  const socket = herdrSocket(env, dataRoot)
  const timeout = command.waits === true ? null : 30_000
  let response: unknown
  let text: string | undefined
  try {
    if (command.run !== undefined) ({ response, text } = await command.run(request, (next) => sendHerdrRequest(socket, next, timeout)))
    else response = await sendHerdrRequest(socket, request, timeout)
  } catch (error) {
    process.stderr.write(`${JSON.stringify(transportError(request.id, socket, env, error))}\n`)
    return 1
  }
  const hasError = typeof response === 'object' && response !== null && 'error' in response
  if (hasError) {
    process.stderr.write(`${JSON.stringify(response)}\n`)
    return 1
  }
  if (text !== undefined) process.stdout.write(text)
  else if (command.output === 'read') {
    const read = (response as { result?: { read?: { text?: unknown } } }).result?.read?.text
    if (typeof read === 'string') process.stdout.write(read)
  } else if (command.output !== 'quiet') process.stdout.write(`${JSON.stringify(response)}\n`)
  return 0
}

/** True when nothing listens on the socket (herdr's `server_not_running_error`). */
export function isServerNotRunning(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ECONNREFUSED'
}

/**
 * herdr's `server_not_running` response (`src/cli/server_not_running.rs`) for a dead
 * socket; any other transport failure keeps its message.
 */
export function transportError(id: string, socket: string, env: NodeJS.ProcessEnv, error: unknown): { id: string; error: { code: string; message: string } } {
  if (!isServerNotRunning(error)) return { id, error: { code: 'transport_error', message: error instanceof Error ? error.message : String(error) } }
  const session = env['HERDR_SESSION']
  const attach = session !== undefined && session.length > 0 && session !== 'default' ? `herdr session attach ${session}` : 'herdr'
  return { id, error: { code: 'server_not_running', message: `no herdr server is running at ${socket}; run \`${attach}\` to start or attach it` } }
}

// ---- multi-request commands -------------------------------------------------------

const cliError = (id: string, code: string, message: string) => ({ id, error: { code, message } })

/**
 * herdr's `agent start` CLI (`src/cli/agent.rs` `agent_start` / `wait_for_named_agent`):
 * start, then poll the agent by name every 100 ms until it is ready for input, has
 * become something else, is blocked, or the start timeout passes.
 */
async function agentStartFlow(request: HerdrRequest, send: (request: HerdrRequest) => Promise<unknown>): Promise<{ response: unknown }> {
  const name = String(request.params['name'])
  const paneId = String(request.params['pane_id'])
  const kindLabel = String(request.params['kind']).trim().toLowerCase()
  const timeoutMs = typeof request.params['timeout_ms'] === 'number' ? request.params['timeout_ms'] : 30_000
  const started = (await send(request)) as { result?: { agent?: Record<string, unknown> } }
  if (started.result?.agent === undefined) return { response: started }
  const terminal = started.result.agent['terminal_id']
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (Date.now() >= deadline) {
      await send({ id: 'cli:agent:start:timeout', method: 'agent.get', params: { target: name } }).catch(() => undefined)
      return { response: cliError('cli:agent:start', 'timeout', 'timed out waiting for agent startup') }
    }
    let got = (await send({ id: 'cli:agent:start', method: 'agent.get', params: { target: name } })) as { result?: { agent?: Record<string, unknown> } }
    if (got.result === undefined) got = (await send({ id: 'cli:agent:start', method: 'agent.get', params: { target: paneId } })) as typeof got
    const agent = got.result?.agent
    if (agent !== undefined) {
      const lost = cliError('cli:agent:start', 'agent_name_not_found', `named agent ${name} no longer owns the target terminal`)
      if (agent['terminal_id'] !== terminal) return { response: lost }
      if (typeof agent['agent'] === 'string' && agent['agent'] !== kindLabel) {
        return { response: cliError('cli:agent:start', 'agent_kind_mismatch', `expected ${kindLabel}, detected ${agent['agent']}`) }
      }
      if (agent['name'] !== name) return { response: lost }
      const status = agent['agent_status']
      if (status === 'blocked') return { response: cliError('cli:agent:start', 'agent_not_ready', `agent ${name} is blocked during startup and is not ready for prompts`) }
      if ((status === 'idle' || status === 'done') && agent['interactive_ready'] === true) return { response: { ...started, result: { ...started.result, agent } } }
      if ((status === 'idle' || status === 'done') && agent['launch_pending'] !== true) {
        return { response: cliError('cli:agent:start', 'agent_start_failed', 'agent process exited before becoming interactive') }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/** herdr's `agent explain` output: a summary, `--verbose` for the evidence, `--json` raw. */
async function agentExplainFlow(request: HerdrRequest, send: (request: HerdrRequest) => Promise<unknown>): Promise<{ response: unknown; text?: string }> {
  const { __json, __verbose, ...params } = request.params
  const response = (await send({ ...request, params })) as { result?: { explain?: Record<string, unknown> } }
  const explain = response.result?.explain
  if (explain === undefined) return { response }
  if (__json === true) return { response, text: `${JSON.stringify(explain)}\n` }
  const str = (value: unknown, fallback: string): string => (typeof value === 'string' ? value : fallback)
  const lines = [
    `agent: ${str(explain['agent'], 'unknown')}`,
    `state: ${str(explain['state'], 'unknown')}`,
    `manifest: ${str(explain['manifest_source'], 'none')} ${str(explain['manifest_version'], 'unknown')}`
  ]
  const rules = Array.isArray(explain['evaluated_rules']) ? (explain['evaluated_rules'] as Record<string, unknown>[]) : []
  const matched = explain['matched_rule'] as Record<string, unknown> | null
  if (matched !== null && typeof matched === 'object') {
    lines.push(`rule: ${str(matched['id'], '-')} (region=${str(matched['region'], '-')} priority=${Number(matched['priority'] ?? 0)})`)
    const preview = (rules.find((rule) => rule['id'] === matched['id'])?.['evidence'] as Record<string, unknown> | undefined)?.['region_preview']
    if (typeof preview === 'string' && preview.length > 0) lines.push(`evidence: ${JSON.stringify(preview)}`)
  } else lines.push('rule: none')
  for (const key of ['fallback_reason', 'screen_detection_skip_reason', 'skipped_update_reason', 'warning'] as const) {
    if (typeof explain[key] === 'string') lines.push(`${key === 'warning' ? 'warning' : key}: ${explain[key] as string}`)
  }
  if (__verbose === true) {
    lines.push(`visible: idle=${explain['visible_idle'] === true} blocker=${explain['visible_blocker'] === true} working=${explain['visible_working'] === true}`)
    lines.push(`cached_remote_version: ${str(explain['cached_remote_version'], 'none')}`)
    lines.push(`local_override_shadowing_remote: ${explain['local_override_shadowing_remote'] === true}`)
    for (const key of ['remote_update_status', 'remote_update_error'] as const) if (typeof explain[key] === 'string') lines.push(`${key}: ${explain[key] as string}`)
    if (rules.length > 0) {
      lines.push('evaluated_rules:')
      for (const rule of rules) {
        const evidence = (rule['evidence'] ?? {}) as Record<string, unknown>
        lines.push(`  ${rule['matched'] === true ? '\u2713' : '\u2717'} ${str(rule['id'], '-')} priority=${Number(rule['priority'] ?? 0)} region=${str(rule['region'], '-')} state=${str(rule['state'], 'unknown')}`)
        lines.push(`    matchers: contains=${JSON.stringify(evidence['contains'] ?? [])} regex=${JSON.stringify(evidence['regex'] ?? [])} line_regex=${JSON.stringify(evidence['line_regex'] ?? [])} all=${Number(evidence['all_count'] ?? 0)} any=${Number(evidence['any_count'] ?? 0)} not=${Number(evidence['not_count'] ?? 0)}`)
        lines.push(`    region: bytes=${Number(evidence['region_bytes'] ?? 0)} preview=${JSON.stringify(evidence['region_preview'] ?? '')}`)
      }
    }
  }
  return { response, text: `${lines.join('\n')}\n` }
}

/** herdr's `integration install|uninstall`: the messages, one per line. */
async function integrationMessagesFlow(request: HerdrRequest, send: (request: HerdrRequest) => Promise<unknown>): Promise<{ response: unknown; text?: string }> {
  const response = (await send(request)) as { result?: { details?: { messages?: unknown } } }
  const messages = response.result?.details?.messages
  if (!Array.isArray(messages)) return { response }
  return { response, text: messages.map((message) => `${String(message)}\n`).join('') }
}

/**
 * herdr's `integration status`: one `target: state` line per integration this host can
 * install. herdr's line also names the hook's version and path, which `integration.list`
 * does not carry.
 */
async function integrationStatusFlow(request: HerdrRequest, send: (request: HerdrRequest) => Promise<unknown>): Promise<{ response: unknown; text?: string }> {
  const { __outdated, ...params } = request.params
  const response = (await send({ ...request, params })) as { result?: { integrations?: Record<string, unknown>[] } }
  const integrations = response.result?.integrations
  if (integrations === undefined) return { response }
  const label = (state: unknown): string => (state === 'not_installed' ? 'not installed' : String(state))
  const lines = integrations
    .filter((entry) => (__outdated === true ? entry['state'] === 'outdated' : entry['state'] !== 'not_installed' || entry['available'] === true))
    .map((entry) => `${String(entry['label'])}: ${label(entry['state'])}\n`)
  return { response, text: lines.join('') }
}

/** herdr's `server agent-manifests`: the status as text, `--json` for the response. */
async function agentManifestsFlow(request: HerdrRequest, send: (request: HerdrRequest) => Promise<unknown>): Promise<{ response: unknown; text?: string }> {
  const { __json, ...params } = request.params
  const response = (await send({ ...request, params })) as { result?: Record<string, unknown> }
  const result = response.result
  if (result === undefined || __json === true) return { response }
  const str = (value: unknown, fallback: string): string => (typeof value === 'string' ? value : fallback)
  const lines = [
    `last check: ${typeof result['last_check_unix'] === 'number' ? String(result['last_check_unix']) : 'never'}`,
    `result: ${str(result['last_result'], 'not checked')}`,
    ''
  ]
  const manifests = Array.isArray(result['manifests']) ? (result['manifests'] as Record<string, unknown>[]) : []
  for (const manifest of manifests) {
    const shadowing = manifest['local_override_shadowing_remote'] === true
    const marker = shadowing ? '!' : typeof manifest['remote_update_error'] === 'string' ? 'x' : ' '
    lines.push(`${marker} ${str(manifest['agent'], '-').padEnd(9)} ${str(manifest['source_kind'], '-').padEnd(14)} active ${str(manifest['active_version'], '-').padEnd(14)} remote ${str(manifest['cached_remote_version'], '-').padEnd(14)} ${str(manifest['remote_update_result'], 'not checked')}`)
    if (typeof manifest['remote_update_error'] === 'string') lines.push(`  ${manifest['remote_update_error']}`)
    else if (shadowing) lines.push('  local override shadows cached remote rules')
    else if (typeof manifest['warning'] === 'string') lines.push(`  ${manifest['warning']}`)
  }
  return { response, text: `${lines.join('\n')}\n` }
}
